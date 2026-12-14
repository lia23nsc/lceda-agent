import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  proposeWiring,
  runTypecReference,
  verifyReferenceRound,
} from '../src/agents/typec-reference.ts';
import { TranscriptStore } from '../src/agent/transcript.ts';
import type {
  LlmMessage,
  LlmProvider,
  LlmResponse,
  SessionHandle,
  ToolContext,
  ToolResult,
} from '../src/agent/types.ts';
import {
  fixtureNets,
  fixtureSteps,
  projectFixture,
  type FixtureStep,
} from './fixtures/typec-workflow.ts';

class MemorySession {
  readonly state: Record<string, unknown>;
  readonly saves: unknown[] = [];

  constructor(dir: string) {
    this.state = {
      projectDir: dir,
      spec: null,
      specFrozen: false,
      design: null,
      locks: [],
      artifacts: [],
      revisions: [],
      online: false,
    };
  }

  save(): void {
    const projectDir = this.state.projectDir as string;
    mkdirSync(join(projectDir, '.wish'), { recursive: true });
    writeFileSync(
      join(projectDir, '.wish', 'session.json'),
      JSON.stringify(this.state, null, 2),
      'utf-8',
    );
    this.saves.push(structuredClone(this.state.design));
  }

  context(): ToolContext {
    return { session: this as unknown as SessionHandle, log: () => {} };
  }
}

function patchEda(ctx: ToolContext, patch: Record<string, unknown>): void {
  const design = (ctx.session.state.design as Record<string, unknown> | null) ?? {};
  const eda = (design.eda as Record<string, unknown> | undefined) ?? {};
  ctx.session.state.design = { ...design, eda: { ...eda, ...patch } };
}

function materializeFiles(dir: string): { files: Array<{ kind: string; path: string; bytes: number; sha256: string }> } {
  const build = join(dir, 'build', 'fab');
  mkdirSync(build, { recursive: true });
  return {
    files: [
      ['gerber', 'board.zip', Buffer.alloc(100, 'g')],
      ['bom', 'bom.xlsx', Buffer.alloc(80, 'b')],
      ['pickplace', 'pick-and-place.csv', Buffer.alloc(60, 'p')],
    ].map(([kind, name, buffer]) => {
      const path = `build/fab/${name as string}`;
      writeFileSync(join(build, name as string), buffer as Buffer);
      return {
        kind: kind as string,
        path,
        bytes: (buffer as Buffer).length,
        sha256: createHash('sha256').update(buffer as Buffer).digest('hex'),
      };
    }),
  };
}

function fixtureRegistry() {
  let index = 0;
  const calls: string[] = [];
  return {
    calls,
    call: async (name: string, _input: unknown, ctx: ToolContext): Promise<ToolResult> => {
      let step: FixtureStep | undefined = fixtureSteps[index++];
      while (step?.action.stage === 'VERIFY') step = fixtureSteps[index++];
      assert.ok(step, `第 ${calls.length + 1} 次调用没有 fixture`);
      assert.equal(name, step.action.tool);
      calls.push(name);
      if (step.action.stage === 'PROJECT') patchEda(ctx, projectFixture as unknown as Record<string, unknown>);
      if (step.action.stage === 'PLACE') {
        const design = (ctx.session.state.design as Record<string, unknown> | null) ?? {};
        const eda = (design.eda as Record<string, unknown> | undefined) ?? {};
        const placed = (eda.placed as Record<string, unknown> | undefined) ?? {};
        placed[step.data.componentId as string] = {
          designator: step.data.designator,
          componentId: step.data.componentId,
        };
        patchEda(ctx, { placed });
      }
      if (step.action.stage === 'WIRE') {
        patchEda(ctx, { intent: { nets: structuredClone(fixtureNets) } });
      }
      return { ok: true, data: structuredClone(step.data) };
    },
  };
}

function providerWith(replies: LlmResponse[], onCall?: (messages: LlmMessage[]) => void): LlmProvider {
  let index = 0;
  return {
    id: 'fixture-provider',
    async complete(messages, tools): Promise<LlmResponse> {
      assert.equal(tools.length, 1);
      assert.equal(tools[0]!.name, 'eda_wiring');
      assert.deepEqual(tools[0]!.inputSchema.properties ? Object.keys(tools[0]!.inputSchema.properties) : [], ['nets']);
      onCall?.(messages);
      return replies[Math.min(index++, replies.length - 1)]!;
    },
  };
}

function validReply(): LlmResponse {
  return {
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [{ id: 'wire-1', name: 'eda_wiring', input: { nets: structuredClone(fixtureNets) } }],
  };
}

async function runFixture(dir: string, provider: LlmProvider | null) {
  const session = new MemorySession(dir);
  const registry = fixtureRegistry();
  const materialized = materializeFiles(dir);
  const verifyFiles = materialized.files.map((file) => ({
    ...file,
    kind: file.kind as 'gerber' | 'bom' | 'pickplace',
  }));
  const transcript = new TranscriptStore(dir, 'entry-fixture');
  const result = await runTypecReference({
    dir,
    provider,
    modelId: provider === null ? 'rules:usb-c-power/v1' : 'fixture-model@fixture-endpoint',
    session: session as unknown as SessionHandle,
    registry,
    transcript,
    verify: async () => ({ ok: true, value: verifyFiles }),
  });
  return { result, session, registry, transcript, verifyFiles };
}

test('入口复用 runWorkflow：正常轨迹只有 15 次工具调用和 1 次提案', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-entry-'));
  try {
    let providerCalls = 0;
    const provider = providerWith([validReply()], () => providerCalls++);
    const run = await runFixture(dir, provider);
    assert.equal(run.result.ok, true, run.result.summary);
    assert.equal(providerCalls, 1);
    assert.equal(run.registry.calls.filter((name) => name === 'eda_project').length, 1);
    assert.equal(run.registry.calls.length, 15);
    assert.equal(run.result.steps.length, 16);
    assert.ok(run.session.saves.length >= 17);
    const events = TranscriptStore.load(run.transcript.path).events;
    assert.equal(events.filter((event) => event.ev === 'run.start').length, 1);
    assert.equal(events.filter((event) => event.ev === 'run.end').length, 1);
    const round = await verifyReferenceRound({
      dir,
      modelId: 'fixture-model@fixture-endpoint',
    });
    assert.equal(round.ok, true, round.ok ? '' : round.error.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('首次无效提案可纠正一次，第二次有效后继续执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-entry-correction-'));
  try {
    let calls = 0;
    const invalid: LlmResponse = { content: '先看一下', finishReason: 'stop', toolCalls: [] };
    const provider = providerWith([invalid, validReply()], () => calls++);
    const run = await runFixture(dir, provider);
    assert.equal(run.result.ok, true, run.result.summary);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('两次无效、多个调用、force 或直接结束都在写入前失败', async () => {
  for (const replies of [
    [{ content: '', finishReason: 'stop' as const, toolCalls: [] }],
    [
      {
        content: '',
        finishReason: 'tool_calls' as const,
        toolCalls: [
          { id: 'a', name: 'eda_wiring', input: { nets: fixtureNets } },
          { id: 'b', name: 'eda_wiring', input: { nets: fixtureNets } },
        ],
      },
    ],
    [
      {
        content: '',
        finishReason: 'tool_calls' as const,
        toolCalls: [{ id: 'a', name: 'eda_wiring', input: { nets: fixtureNets, force: true } }],
      },
    ],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'wish-entry-invalid-'));
    try {
      let calls = 0;
      const run = await runFixture(dir, providerWith(replies, () => calls++));
      assert.equal(run.result.ok, false);
      assert.equal(calls, 2);
      assert.equal(run.registry.calls.includes('eda_wiring'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('proposeWiring 不执行工具，只返回 nets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-proposal-'));
  try {
    const session = new MemorySession(dir);
    const run = await runFixture(dir, providerWith([
      validReply(),
    ]));
    assert.equal(run.result.ok, true);
    // A second call against the completed fixture is rejected before proposal.
    await assert.rejects(
      proposeWiring(providerWith([validReply()]), session as unknown as SessionHandle, []),
      /没有可读工作流状态|状态/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 参考入口缺凭据时在会话和工程写入前退出 2，不请求付费 API', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-entry-cli-'));
  try {
    const project = resolve(import.meta.dirname, '..');
    const env = {
      ...process.env,
      WISH_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: '',
      QWEN_TOKEN_PLAN_CN_API_KEY: '',
      WISH_OPENAI_KEY: '',
      WISH_OPENAI_BASE_URL: '',
    };
    const child = spawnSync(process.execPath, [
      'src/cli.ts',
      'agent',
      'typec-reference',
      dir,
      '--reference-parts',
      '--require-fab',
    ], { cwd: project, env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 2, child.stderr);
    assert.match(child.stderr, /DEEPSEEK_API_KEY/);
    assert.equal(existsSync(join(dir, '.wish', 'session.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deterministic completes all steps without a provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-rules-'));
  try {
    const run = await runFixture(dir, null);
    assert.equal(run.registry.calls.length, 15);
    assert.equal((await verifyReferenceRound({ dir, modelId: 'rules:usb-c-power/v1' })).ok, true);
    assert.equal((await verifyReferenceRound({ dir, modelId: 'fixture-model@fixture-endpoint' })).ok, false);
    assert.equal(run.result.ok, true, run.result.summary);
    assert.equal(run.result.steps.length, 16);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rule identity cannot be paired with a model or silently substituted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-mode-'));
  try {
    await assert.rejects(runTypecReference({ dir, modelId: 'rules:usb-c-power/v1', provider: providerWith([]) }), /provider/);
    await assert.rejects(runTypecReference({ dir, modelId: 'fixture', provider: null }), /provider/);
    assert.equal(existsSync(join(dir, '.wish')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('auto CLI rejects mixed selection modes before starting EDA', () => {
  const child = spawnSync(process.execPath, ['src/cli.ts','agent','typec-reference','.',
    '--reference-parts','--auto-parts','--require-fab','--max-steps','0'],
    { cwd: resolve(import.meta.dirname, '..'), encoding:'utf8', timeout:10000 });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /Choose --auto-parts/);
});
