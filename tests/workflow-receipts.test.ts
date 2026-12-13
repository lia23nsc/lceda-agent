import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_STAGES,
  begin,
  block,
  createFlow,
  settle,
  validateFlow,
  type Check,
  type FlowState,
  type Receipt,
} from '../src/agent/workflow-state.ts';
import { fixtureSteps, type FixtureStep } from './fixtures/typec-workflow.ts';

const spec = {
  version: 1 as const,
  task: 'usb_c_power_sink' as const,
  voltageMv: { value: 5000, source: 'rule' as const },
  currentMa: { value: null, source: 'unknown' as const },
  dataTransfer: { value: false, source: 'rule' as const },
  powerDelivery: { value: false, source: 'rule' as const },
  output: { value: 'header_2p', source: 'rule' as const },
  lockedParts: {
    usb: 'C456012',
    cc1: 'C269716',
    cc2: 'C269716',
    output: 'C124375',
  },
  preferences: [],
};

function initial(): FlowState {
  const result = createFlow({
    taskId: 'fixture-task',
    modelId: 'fixture-model',
    spec,
    maxSteps: 24,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function advance(state: FlowState, fixture: FixtureStep): FlowState {
  const begun = begin(state, fixture.action);
  assert.equal(begun.ok, true, begun.ok ? '' : `${begun.error.code}: ${begun.error.message}`);
  if (!begun.ok) throw new Error(begun.error.message);
  const pending = begun.value.pending!;
  const result = settle(begun.value, {
    seq: pending.seq,
    version: pending.version,
    result: { ok: true, data: structuredClone(fixture.data) },
    ...(fixture.project ? { project: structuredClone(fixture.project) } : {}),
  });
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function advanceThrough(stepCount: number): FlowState {
  let state = initial();
  for (let index = 0; index < stepCount; index++) {
    state = advance(state, fixtureSteps[index]!);
  }
  return state;
}

function receiptFor(
  state: FlowState,
  fixture: FixtureStep,
  overrides: Partial<Receipt> = {},
): Receipt {
  const pending = state.pending!;
  return {
    seq: pending.seq,
    version: pending.version,
    result: { ok: true, data: structuredClone(fixture.data) },
    ...(fixture.project ? { project: structuredClone(fixture.project) } : {}),
    ...overrides,
  };
}

test('固定 16 步回执从 PROJECT 推进到 DONE', () => {
  assert.equal(fixtureSteps.length, 16);
  const state = advanceThrough(fixtureSteps.length);
  assert.equal(state.status, 'done');
  assert.equal(state.stage, 'DONE');
  assert.equal(state.version, 10);
  assert.equal(state.nextSeq, 16);
  assert.equal(state.pending, undefined);
  assert.ok(ACTIVE_STAGES.every((stage) => state.evidence[stage]));
  assert.equal(state.files?.length, 3);
  assert.equal(validateFlow(state).ok, true);
});

test('PLACE 在第四件前只保留实例，不提前盖 PLACE 章', () => {
  let state = advanceThrough(3);
  for (let index = 3; index < 6; index++) {
    state = advance(state, fixtureSteps[index]!);
    assert.equal(state.stage, 'PLACE');
    assert.equal(state.evidence.PLACE, undefined);
  }
  state = advance(state, fixtureSteps[6]!);
  assert.equal(state.stage, 'WIRE');
  assert.ok(state.evidence.PLACE);
  assert.equal(Object.keys(state.placed).length, 4);
});

test('每个阶段的成功回执删掉关键证据后都不能推进', () => {
  const deletePaths = [
    ['isolated'],
    ['devices'],
    ['checked'],
    ['componentId'],
    ['componentId'],
    ['componentId'],
    ['componentId'],
    ['wiringVerified'],
    ['schematic'],
    ['netSource'],
    ['layer11Count'],
    ['placed'],
    ['complete'],
    ['pcb'],
    ['files'],
    ['files'],
  ];
  for (let index = 0; index < fixtureSteps.length; index++) {
    const state = advanceThrough(index);
    const fixture = fixtureSteps[index]!;
    const begun = begin(state, fixture.action);
    assert.equal(begun.ok, true);
    if (!begun.ok) continue;
    const data = structuredClone(fixture.data);
    delete data[deletePaths[index]![0]!];
    const result = settle(begun.value, {
      seq: begun.value.pending!.seq,
      version: begun.value.pending!.version,
      result: { ok: true, data },
      ...(fixture.project ? { project: fixture.project } : {}),
    });
    assert.equal(result.ok, false, `第 ${index + 1} 步删字段后不应通过`);
    assert.equal(result.ok === false && result.error.code, 'WORKFLOW_EVIDENCE_MISSING');
  }
});

test('序号、版本和待决状态不匹配时保留原状态', () => {
  const state = initial();
  const fixture = fixtureSteps[0]!;
  const begun = begin(state, fixture.action);
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const before = structuredClone(begun.value);
  for (const receipt of [
    receiptFor(begun.value, fixture, { seq: 99 }),
    receiptFor(begun.value, fixture, { version: 99 }),
  ]) {
    const result = settle(begun.value, receipt);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, 'WORKFLOW_RECEIPT_MISMATCH');
    assert.deepEqual(begun.value, before);
  }
  const noPending = settle(initial(), receiptFor(begun.value, fixture));
  assert.equal(noPending.ok === false && noPending.error.code, 'WORKFLOW_RECEIPT_MISMATCH');
});

test('工具失败保留原始错误码，调用方可据此 block', () => {
  const fixture = fixtureSteps[0]!;
  const begun = begin(initial(), fixture.action);
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const result = settle(begun.value, {
    seq: 0,
    version: 1,
    result: { ok: false, error: { code: 'EDA_PROJECT_FAILED', message: 'editor failed' } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.error.code, 'EDA_PROJECT_FAILED');
  const stopped = block(begun.value, result.ok === false ? result.error : { code: 'X', message: 'x' });
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.pending?.seq, 0);
});

test('空搜索、部分封装失败、重复组件和伪造官方来源均被拒绝', () => {
  let state = advanceThrough(1);
  let begun = begin(state, fixtureSteps[1]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    assert.equal(settle(begun.value, {
      seq: 1, version: 1, result: { ok: true, data: { devices: [] } },
    }).ok, false);
  }

  state = advanceThrough(2);
  begun = begin(state, fixtureSteps[2]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    assert.equal(settle(begun.value, {
      seq: 2,
      version: 2,
      result: {
        ok: true,
        data: {
          checked: 3,
          usable: ['C456012', 'C269716', 'C124375'],
          blocked: [{ lcsc: 'C456012' }],
          errors: [],
        },
      },
    }).ok, false);
  }

  state = advanceThrough(4);
  const cc1 = fixtureSteps[4]!;
  const cc1Begun = begin(state, cc1.action);
  assert.equal(cc1Begun.ok, true);
  if (cc1Begun.ok) {
    const duplicate = structuredClone(cc1.data);
    duplicate.componentId = 'component-usb';
    assert.equal(settle(cc1Begun.value, {
      seq: cc1Begun.value.pending!.seq,
      version: cc1Begun.value.pending!.version,
      result: { ok: true, data: duplicate },
    }).ok, false);
  }

  state = advanceThrough(9);
  begun = begin(state, fixtureSteps[9]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    const fake = structuredClone(fixtureSteps[9]!.data);
    fake.netSource = 'intent';
    assert.equal(settle(begun.value, {
      seq: begun.value.pending!.seq,
      version: begun.value.pending!.version,
      result: { ok: true, data: fake },
    }).ok, false);
  }
});

test('未知飞线、缺失 DRC 和文件摘要不符均停在对应阶段', () => {
  let state = advanceThrough(12);
  let begun = begin(state, fixtureSteps[12]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    assert.equal(settle(begun.value, {
      seq: begun.value.pending!.seq,
      version: begun.value.pending!.version,
      result: {
        ok: true,
        data: { engine: 'official', jobState: 'completed', ratlinesAfter: null, complete: false },
      },
    }).ok, false);
  }

  state = advanceThrough(13);
  begun = begin(state, fixtureSteps[13]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    const missingDrc = structuredClone(fixtureSteps[13]!.data);
    delete (missingDrc.pcb as Record<string, unknown>).drc;
    assert.equal(settle(begun.value, {
      seq: begun.value.pending!.seq,
      version: begun.value.pending!.version,
      result: { ok: true, data: missingDrc },
    }).ok, false);
  }

  state = advanceThrough(15);
  begun = begin(state, fixtureSteps[15]!.action);
  assert.equal(begun.ok, true);
  if (begun.ok) {
    const badSummary = structuredClone(fixtureSteps[15]!.data);
    (badSummary.files as Array<{ bytes: number }>)[0]!.bytes = 101;
    assert.equal(settle(begun.value, {
      seq: begun.value.pending!.seq,
      version: begun.value.pending!.version,
      result: { ok: true, data: badSummary },
    }).ok, false);
  }
});
