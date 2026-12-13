import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEdaAgent, verifiedFabFinish } from '../src/agents/eda-agent.ts';
import { Session } from '../src/agent/session.ts';
import type { LlmProvider, Step, ToolResult } from '../src/agent/types.ts';

const fabResult: ToolResult = {
  ok: true,
  data: {
    gate: { ok: true },
    files: [
      { kind: 'gerber', path: '/tmp/board.zip', bytes: 100 },
      { kind: 'bom', path: '/tmp/bom.xlsx', bytes: 80 },
      { kind: 'pickplace', path: '/tmp/pick-and-place.csv', bytes: 60 },
    ],
  },
};

const step = (index: number, tool: string, result: ToolResult): Step => ({
  index,
  tool,
  input: {},
  result,
  ms: 1,
  at: '2026-12-14T00:00:00.000Z',
});

test('结束检查复用当前制造包判据', () => {
  assert.equal(verifiedFabFinish([step(0, 'eda_fab', fabResult)]), undefined);
  assert.match(
    verifiedFabFinish([
      step(0, 'eda_fab', fabResult),
      step(1, 'eda_pcb_layout', {
        ok: false,
        error: { code: 'PCB_LAYOUT_FAILED', message: '布局失败可能留下部分修改' },
      }),
    ]) ?? '',
    /当前版本缺少/,
  );
  assert.match(
    verifiedFabFinish([
      step(0, 'eda_fab', fabResult),
      step(1, 'eda_review', {
        ok: true,
        data: { verdict: 'fail', mustFix: ['断线'], blocked: [] },
      }),
    ]) ?? '',
    /当前版本缺少/,
  );
});

test('模型提前结束或尝试强制导出都无法通过制造验收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-delivery-'));
  try {
    const session = Session.create(dir);
    let turn = 0;
    const provider: LlmProvider = {
      id: 'fixture',
      async complete() {
        if (turn++ === 0) return {
          content: '',
          toolCalls: [{ id: '1', name: 'eda_fab', input: { force: true } }],
          finishReason: 'tool_calls',
        };
        return { content: '已成功交付', toolCalls: [], finishReason: 'stop' };
      },
    };
    const result = await runEdaAgent(provider, session, '设计一块板并导出制造文件', { requireVerifiedFab: true });
    assert.equal(result.ok, false);
    assert.equal(result.failedAt, 'verification');
    const attempt = result.steps[0]?.result;
    assert.ok(attempt && !attempt.ok);
    assert.equal(attempt.error.code, 'TOOL_CALL_NOT_ALLOWED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('明确的设计缺口在 PCB 同步前反馈给模型，并允许修复后重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-preflight-'));
  try {
    const session = Session.create(dir);
    let turn = 0;
    const provider: LlmProvider = {
      id: 'fixture',
      async complete() {
        return turn++ < 2 ? {
          content: '',
          toolCalls: [{ id: String(turn), name: 'eda_pcb_sync', input: {} }],
          finishReason: 'tool_calls',
        } : { content: '需要补齐器件', toolCalls: [], finishReason: 'stop' };
      },
    };
    const result = await runEdaAgent(provider, session, 'Type-C 验收', {
      requireVerifiedFab: true,
      validateDesign: () => '需要确认 CC 电阻阻值',
    });
    assert.equal(result.ok, false);
    assert.equal(result.steps.length, 2);
    for (const { result: step } of result.steps) {
      assert.ok(!step.ok);
      assert.equal(step.error.code, 'DESIGN_REQUIREMENT_UNMET');
      assert.equal(step.error.message, '需要确认 CC 电阻阻值');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
