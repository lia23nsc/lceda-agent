import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlow, readFlow, type FlowState, type VerifiedFile } from '../src/agent/workflow-state.ts';
import { runWorkflow, type WorkflowDependencies } from '../src/agent/workflow.ts';
import { referenceSpec } from '../src/design/recipes/usb-c-power.ts';
import type { SessionHandle, ToolContext, ToolResult } from '../src/agent/types.ts';
import { fixtureNets, fixtureSteps, projectFixture } from './fixtures/typec-workflow.ts';

import { Session } from '../src/agent/session.ts';
import { reconcile } from '../src/agent/reconcile.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('真实磁盘回执只能结算一次，身份、版本、预算、证据不符时不写入',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p5-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const session=Session.create(dir);
  const save=session.save.bind(session);
  let saves=0;
  session.save=()=>{if (++saves===3) throw Error('crash'); save();};
  const harness=deps(session as unknown as RecoverySession);
  assert.equal((await runWorkflow(initial(),{...harness,journal:true})).ok,false);
  const disk=Session.open(dir);
  const snapshot=structuredClone(disk.state.design);
  const active=async()=>projectFixture.projectId;
  await assert.rejects(reconcile(dir,async()=>'wrong'));
  for(const patch of [{version:9},{nextSeq:99},{maxSteps:1},{status:'blocked'},{schema:3}]) {
    disk.state.design=structuredClone(snapshot);
    Object.assign((disk.state.design as {workflow:object}).workflow,patch);
    disk.save();
    await assert.rejects(reconcile(dir,active));
  }
  disk.state.design=structuredClone(snapshot);
  delete (disk.state.design as {receipt?:unknown}).receipt;
  disk.save();
  await assert.rejects(reconcile(dir,active));
  disk.state.design=snapshot;
  disk.save();
  await assert.rejects(reconcile(dir,async()=>{
    disk.state.online=false;
    disk.save();
    return projectFixture.projectId;
  }),/STATE_CHANGED/);
  assert.equal((await reconcile(dir,active)).stage,'SEARCH');
  await assert.rejects(reconcile(dir,active));
  assert.equal(harness.counts().calls,1);
});

class RecoverySession {
  state: Record<string, unknown>;
  saved: unknown[] = [];
  saveCalls = 0;
  failSaveAt = new Set<number>();

  constructor(copyFrom?: RecoverySession) {
    this.state = {
      projectDir: 'E:/fixture-project',
      spec: null,
      specFrozen: false,
      design: copyFrom?.saved.at(-1) ? structuredClone(copyFrom.saved.at(-1)) : null,
      locks: [],
      artifacts: [],
      revisions: [],
      online: false,
    };
  }

  save(): void {
    this.saveCalls++;
    if (this.failSaveAt.has(this.saveCalls)) throw new Error(`save ${this.saveCalls} failed`);
    this.saved.push(structuredClone(this.state.design));
  }

  context(): ToolContext {
    return { session: this as unknown as SessionHandle, log: () => {} };
  }
}

function initial(): FlowState {
  const created = createFlow({
    taskId: 'recovery-task',
    modelId: 'fixture-model',
    spec: referenceSpec(),
    maxSteps: 24,
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error(created.error.message);
  return created.value;
}

function patchProject(ctx: ToolContext): void {
  const design = (ctx.session.state.design as Record<string, unknown> | null) ?? {};
  ctx.session.state.design = { ...design, eda: { ...projectFixture } };
}

function deps(
  session: RecoverySession,
  options: {
    call?: (name: string, input: unknown, ctx: ToolContext) => Promise<ToolResult>;
    record?: () => void;
  } = {},
): WorkflowDependencies & { counts: () => { calls: number; proposals: number; verifies: number; records: number } } {
  let calls = 0;
  let proposals = 0;
  let verifies = 0;
  let records = 0;
  let fixtureIndex = 0;
  const base: WorkflowDependencies = {
    session: session as unknown as SessionHandle,
    call: async (name, input, ctx) => {
      calls++;
      if (options.call) return options.call(name, input, ctx);
      let fixture = fixtureSteps[fixtureIndex++];
      while (fixture?.action.stage === 'VERIFY') fixture = fixtureSteps[fixtureIndex++];
      assert.ok(fixture);
      assert.equal(name, fixture.action.tool);
      if (fixture.action.stage === 'PROJECT') patchProject(ctx);
      if (fixture.action.stage === 'WIRE') {
        const design = (ctx.session.state.design as Record<string, unknown> | null) ?? {};
        ctx.session.state.design = {
          ...design,
          eda: { ...(design.eda as Record<string, unknown>), intent: { nets: structuredClone(fixtureNets) } },
        };
      }
      return { ok: true, data: structuredClone(fixture.data) };
    },
    propose: async () => {
      proposals++;
      return { nets: structuredClone(fixtureNets) };
    },
    verify: async () => {
      verifies++;
      return {
        ok: true,
        value: structuredClone((fixtureSteps.at(-1)!.data as { files: VerifiedFile[] }).files),
      };
    },
    record: () => {
      records++;
      options.record?.();
    },
  };
  return {
    ...base,
    counts: () => ({ calls, proposals, verifies, records }),
  };
}

test('写前保存失败时工具调用为 0', async () => {
  const session = new RecoverySession();
  session.failSaveAt.add(1);
  const harness = deps(session);
  const result = await runWorkflow(initial(), harness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /写前保存失败/);
  assert.equal(harness.counts().calls, 0);
  assert.equal(session.saved.length, 0);
});

test('外部写入后保存失败，重启看到 pending 且不会重放', async () => {
  const first = new RecoverySession();
  first.failSaveAt.add(2);
  const firstHarness = deps(first);
  const result = await runWorkflow(initial(), firstHarness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /回执后保存失败/);
  assert.equal(firstHarness.counts().calls, 1);

  const second = new RecoverySession();
  second.state.design = structuredClone(first.saved[0]);
  const secondHarness = deps(second);
  const resumed = await runWorkflow(initial(), secondHarness);
  assert.equal(resumed.ok, false);
  assert.match(resumed.summary, /WORKFLOW_RECONCILE_REQUIRED/);
  assert.equal(secondHarness.counts().calls, 0);
});

test('调用抛错后保存阻塞状态，后续运行无 EDA 写入', async () => {
  const session = new RecoverySession();
  const harness = deps(session, {
    call: async () => {
      throw new Error('CLI timeout');
    },
  });
  const result = await runWorkflow(initial(), harness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /WORKFLOW_IO_FAILED/);
  assert.equal(harness.counts().calls, 1);

  const current = readFlow(session.state.design);
  assert.equal(current.ok, true);
  assert.equal(current.ok && current.value?.status, 'blocked');
  assert.equal(current.ok && current.value?.pending?.seq, 0);

  const retried = deps(session);
  const second = await runWorkflow(initial(), retried);
  assert.equal(second.ok, false);
  assert.equal(retried.counts().calls, 0);
});

test('成功回执证据不足时保留 pending 并阻塞', async () => {
  const session = new RecoverySession();
  const harness = deps(session, {
    call: async (name, _input, ctx) => {
      if (name === 'eda_project') {
        patchProject(ctx);
        return { ok: true, data: {} };
      }
      throw new Error('不应继续');
    },
  });
  const result = await runWorkflow(initial(), harness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /WORKFLOW_EVIDENCE_MISSING/);
  assert.equal(harness.counts().calls, 1);
  const current = readFlow(session.state.design);
  assert.equal(current.ok && current.value?.status, 'blocked');
  assert.equal(current.ok && current.value?.pending?.action.stage, 'PROJECT');
});

test('记录抛错返回失败，不自动重发已经成功的外部写入', async () => {
  const session = new RecoverySession();
  const harness = deps(session, {
    record: () => {
      throw new Error('transcript unavailable');
    },
  });
  const result = await runWorkflow(initial(), harness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /步骤记录失败/);
  assert.equal(harness.counts().calls, 1);
  assert.equal(harness.counts().records, 1);

  const current = readFlow(session.state.design);
  assert.equal(current.ok && current.value?.nextSeq, 1);
});

test('重复打开已有 pending 的快照时不产生第二次写操作', async () => {
  const session = new RecoverySession();
  const started = initial();
  session.state.design = {
    workflow: {
      ...started,
      version: 1,
      nextSeq: 1,
      pending: {
        seq: 0,
        version: 1,
        action: { stage: 'PROJECT', tool: 'eda_project', input: { fresh: true } },
      },
    },
  };
  const harness = deps(session);
  const result = await runWorkflow(initial(), harness);
  assert.equal(result.ok, false);
  assert.match(result.summary, /WORKFLOW_RECONCILE_REQUIRED/);
  assert.deepEqual(harness.counts(), { calls: 0, proposals: 0, verifies: 0, records: 0 });
});
