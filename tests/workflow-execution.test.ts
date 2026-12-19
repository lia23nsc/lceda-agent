import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readFlow,
  type FlowState,
  type VerifiedFile,
} from '../src/agent/workflow-state.ts';
import { createFlow } from '../src/agent/workflow-state.ts';
import { runWorkflow, type WorkflowDependencies } from '../src/agent/workflow.ts';
import { referenceSpec } from '../src/design/recipes/usb-c-power.ts';
import type { SessionHandle, ToolContext, ToolResult } from '../src/agent/types.ts';
import {
  fixtureNets,
  fixtureSteps,
  projectFixture,
} from './fixtures/typec-workflow.ts';

class MemorySession {
  state: Record<string, unknown>;
  saves: unknown[] = [];
  saveCalls = 0;
  failSaveAt = new Set<number>();

  constructor() {
    this.state = {
      projectDir: 'E:/fixture-project',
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
    this.saveCalls++;
    if (this.failSaveAt.has(this.saveCalls)) throw new Error(`save ${this.saveCalls} failed`);
    this.saves.push(structuredClone(this.state.design));
  }

  context(): ToolContext {
    return { session: this as unknown as SessionHandle, log: () => {} };
  }
}

function initial(maxSteps: number): FlowState {
  const created = createFlow({
    taskId: 'execution-task',
    modelId: 'fixture-model',
    spec: referenceSpec(),
    maxSteps,
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error(created.error.message);
  return created.value;
}

function patchEda(ctx: ToolContext, patch: Record<string, unknown>): void {
  const design = (ctx.session.state.design as Record<string, unknown> | null) ?? {};
  const eda = (design.eda as Record<string, unknown> | undefined) ?? {};
  ctx.session.state.design = { ...design, eda: { ...eda, ...patch } };
}

function dependencies(session: MemorySession) {
  let fixtureIndex = 0;
  let callCount = 0;
  let proposalCount = 0;
  let verifyCount = 0;
  const recorded: number[] = [];
  const callNames: string[] = [];

  const deps: WorkflowDependencies = {
    session: session as unknown as SessionHandle,
    call: async (name, _input, ctx): Promise<ToolResult> => {
      let fixture = fixtureSteps[fixtureIndex++];
      while (fixture?.action.stage === 'VERIFY') fixture = fixtureSteps[fixtureIndex++];
      assert.ok(fixture, `第 ${callCount + 1} 次调用没有 fixture`);
      assert.equal(name, fixture.action.tool);
      callCount++;
      callNames.push(name);
      if (fixture.action.stage === 'PROJECT') {
        patchEda(ctx, projectFixture);
      }
      if (fixture.action.stage === 'WIRE') {
        patchEda(ctx, { intent: { nets: structuredClone(fixtureNets) } });
      }
      return { ok: true, data: structuredClone(fixture.data) };
    },
    propose: async () => {
      proposalCount++;
      return { nets: structuredClone(fixtureNets) };
    },
    verify: async () => {
      verifyCount++;
      const data = fixtureSteps.at(-1)!.data as { files: VerifiedFile[] };
      return { ok: true, value: structuredClone(data.files) };
    },
    record: (step) => {
      recorded.push(step.index);
    },
  };
  return {
    deps,
    counts: () => ({ callCount, proposalCount, verifyCount, recorded: [...recorded], callNames: [...callNames] }),
  };
}

test('非稳压板必须启用直出并拒绝缺失、斜出和未知回执', async () => {
  for(const padExits of [null,{checked:12,unknown:0,diagonal:[{}]},{checked:12,unknown:1,diagonal:[]}]){
    const harness=dependencies(new MemorySession());
    const call=harness.deps.call;
    let enabled=false;
    harness.deps.call=async(name,input,ctx)=>{
      const r=await call(name,input,ctx);
      if(name!=='eda_pcb_route'||!r.ok) return r;
      enabled=(input as {straightExits?:boolean}).straightExits===true;
      return {ok:true,data:{...r.data as object,padExits}};
    };
    const result=await runWorkflow(initial(24),harness.deps);
    assert.equal(enabled,true);
    assert.equal(result.ok,false);
    assert.equal(harness.counts().callNames.at(-1),'eda_pcb_route');
  }
});

test('正常轨迹串行执行 16 步：15 次工具、1 次提案、1 次复核', async () => {
  const session = new MemorySession();
  const harness = dependencies(session);
  const result = await runWorkflow(initial(24), harness.deps);
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.steps.length, 16);
  assert.deepEqual(harness.counts(), {
    callCount: 15,
    proposalCount: 1,
    verifyCount: 1,
    recorded: Array.from({ length: 16 }, (_, index) => index),
    callNames: [
      'eda_project',
      'eda_search',
      'eda_check_footprint',
      'eda_place',
      'eda_place',
      'eda_place',
      'eda_place',
      'eda_wiring',
      'eda_review',
      'eda_pcb_sync',
      'eda_pcb_outline',
      'eda_pcb_layout',
      'eda_pcb_route',
      'eda_review',
      'eda_fab',
    ],
  });
  const current = readFlow(session.state.design);
  assert.equal(current.ok, true);
  assert.equal(current.ok && current.value?.status, 'done');
  assert.equal(current.ok && current.value?.version, 10);
});

test('预算 15 不能到 DONE，预算 16 可以完成且动作顺序相同', async () => {
  const shortSession = new MemorySession();
  const short = dependencies(shortSession);
  const failed = await runWorkflow(initial(15), short.deps);
  assert.equal(failed.ok, false);
  assert.match(failed.summary, /WORKFLOW_BUDGET_EXCEEDED/);
  assert.equal(short.counts().callCount, 15);
  assert.equal(short.counts().verifyCount, 0);
  const shortState = readFlow(shortSession.state.design);
  assert.equal(shortState.ok && shortState.value?.stage, 'VERIFY');
  assert.equal(shortState.ok && shortState.value?.nextSeq, 15);

  const exactSession = new MemorySession();
  const exact = dependencies(exactSession);
  const done = await runWorkflow(initial(16), exact.deps);
  assert.equal(done.ok, true, done.summary);
  assert.equal(exact.counts().callCount, 15);
  assert.equal(exact.counts().proposalCount, 1);
  assert.equal(exact.counts().verifyCount, 1);
});

test('PROJECT 必须从工具写后的设计上下文取完整身份', async () => {
  const session = new MemorySession();
  const harness = dependencies(session);
  harness.deps.call = async (name, _input, ctx) => {
    if (name === 'eda_project') {
      patchEda(ctx, {
        projectId: projectFixture.projectId,
        sessionId: projectFixture.sessionId,
      });
      return {
        ok: true,
        data: {
          isolated: true,
          reused: false,
          projectId: projectFixture.projectId,
          sessionId: projectFixture.sessionId,
        },
      };
    }
    throw new Error('PROJECT 缺身份后不应继续调用');
  };
  const result = await runWorkflow(initial(24), harness.deps);
  assert.equal(result.ok, false);
  assert.match(result.summary, /WORKFLOW_EVIDENCE_MISSING/);
});

test('WIRE 保存的 intent.nets 与登记输入不一致时立即阻塞', async () => {
  const session = new MemorySession();
  const harness = dependencies(session);
  const original = harness.deps.call;
  harness.deps.call = async (name, input, ctx) => {
    if (name === 'eda_wiring') {
      patchEda(ctx, { intent: { nets: [{ name: 'GND', pins: ['J1.A12', 'P1.2'] }] } });
      return { ok: true, data: { wiringVerified: true, issues: [] } };
    }
    return original(name, input, ctx);
  };
  const result = await runWorkflow(initial(24), harness.deps);
  assert.equal(result.ok, false);
  assert.match(result.summary, /intent\.nets/);
  const current = readFlow(session.state.design);
  assert.equal(current.ok && current.value?.status, 'blocked');
  assert.equal(current.ok && current.value?.pending?.action.stage, 'WIRE');
});
