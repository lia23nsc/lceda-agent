import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/agent/session.ts';
import { loadSnapshot, saveSnapshot } from '../src/agent/resume.ts';
import {
  ACTIVE_STAGES,
  attachFlow,
  createFlow,
  readFlow,
  validateFlow,
  type FlowState,
  type SpecV1,
} from '../src/agent/workflow-state.ts';

const spec = (): SpecV1 => ({
  version: 1,
  task: 'usb_c_power_sink',
  voltageMv: { value: 5000, source: 'rule' },
  currentMa: { value: null, source: 'unknown' },
  dataTransfer: { value: false, source: 'rule' },
  powerDelivery: { value: false, source: 'rule' },
  output: { value: 'header_2p', source: 'rule' },
  lockedParts: {
    usb: 'C456012',
    cc1: 'C269716',
    cc2: 'C269716',
    output: 'C124375',
  },
  preferences: [],
});

const start = () => ({
  taskId: 'task-1',
  modelId: 'fixture-model',
  spec: spec(),
  maxSteps: 24,
});

function initialFlow(): FlowState {
  const created = createFlow(start());
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error(created.error.message);
  return created.value;
}

function completedFlow(): FlowState {
  const flow = initialFlow();
  const files = [
    { kind: 'gerber' as const, path: '/fab/board.zip', bytes: 100, sha256: 'a'.repeat(64) },
    { kind: 'bom' as const, path: '/fab/bom.xlsx', bytes: 80, sha256: 'b'.repeat(64) },
    { kind: 'pickplace' as const, path: '/fab/pnp.csv', bytes: 60, sha256: 'c'.repeat(64) },
  ];
  const evidence = Object.fromEntries(
    ACTIVE_STAGES.map((stage, index) => [stage, {
      seq: index,
      version: stage === 'FAB' || stage === 'VERIFY' ? 10 : 1,
    }]),
  ) as FlowState['evidence'];
  return {
    ...flow,
    status: 'done',
    stage: 'DONE',
    version: 10,
    nextSeq: 16,
    evidence,
    bundle: {
      gate: { ok: true },
      files: files.map(({ sha256: _sha256, ...file }) => file),
    },
    files,
  };
}

test('createFlow 生成无虚假证据的初态并复制需求', () => {
  const input = start();
  const created = createFlow(input);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.deepEqual({
    schema: created.value.schema,
    status: created.value.status,
    stage: created.value.stage,
    version: created.value.version,
    nextSeq: created.value.nextSeq,
    placed: created.value.placed,
    nets: created.value.nets,
    evidence: created.value.evidence,
  }, {
    schema: 1,
    status: 'running',
    stage: 'PROJECT',
    version: 0,
    nextSeq: 0,
    placed: {},
    nets: [],
    evidence: {},
  });
  assert.equal(created.value.taskId, 'task-1');
  assert.equal(created.value.modelId, 'fixture-model');
  assert.equal(created.value.maxSteps, 24);
  input.spec.preferences.push('compact');
  assert.deepEqual(created.value.spec.preferences, [], 'createFlow 不能与输入对象共享可变数据');
});

test('createFlow 拒绝空标识、非法预算和畸形需求', () => {
  const cases = [
    { ...start(), taskId: '' },
    { ...start(), modelId: '   ' },
    { ...start(), maxSteps: 0 },
    { ...start(), maxSteps: 2.5 },
    { ...start(), spec: { ...spec(), version: 2 } },
    { ...start(), spec: { ...spec(), voltageMv: { value: 0, source: 'rule' } } },
    { ...start(), spec: { ...spec(), currentMa: { value: 100, source: 'unknown' } } },
    { ...start(), spec: { ...spec(), lockedParts: { usb: 'c456012' } } },
    { ...start(), spec: { ...spec(), preferences: ['tiny'] } },
  ];
  for (const input of cases) {
    const created = createFlow(input as never);
    assert.equal(created.ok, false);
    assert.equal(created.ok === false && created.error.code, 'INVALID_INPUT');
  }
});

test('readFlow 对空设计和无 workflow 的对象返回 null', () => {
  for (const design of [null, undefined, {}, { eda: { lastRun: {} } }]) {
    const read = readFlow(design);
    assert.equal(read.ok, true);
    assert.equal(read.ok && read.value, null);
  }
});

test('readFlow 拒绝未知版本、非法阶段和负数计数', () => {
  const flow = initialFlow();
  for (const bad of [
    { ...flow, schema: 2 },
    { ...flow, stage: 'UNKNOWN' },
    { ...flow, nextSeq: -1 },
    { ...flow, maxSteps: 0 },
  ]) {
    const read = readFlow({ workflow: bad });
    assert.equal(read.ok, false);
    assert.equal(read.ok === false && read.error.code, 'WORKFLOW_STATE_INVALID');
  }
});

test('status=done 与 stage=DONE 必须同时出现', () => {
  const flow = initialFlow();
  for (const bad of [
    { ...flow, status: 'done' },
    { ...flow, stage: 'DONE' },
    { ...flow, status: 'blocked' },
  ]) {
    assert.equal(validateFlow(bad).ok, false);
  }
});

test('DONE 必须具有完整证据、当前版本交付标记和三份文件', () => {
  const complete = completedFlow();
  assert.equal(validateFlow(complete).ok, true, JSON.stringify(validateFlow(complete)));

  const missingEvidence = structuredClone(complete);
  delete missingEvidence.evidence.ROUTE;
  assert.equal(validateFlow(missingEvidence).ok, false);

  const staleFab = structuredClone(complete);
  staleFab.evidence.FAB!.version = 9;
  assert.equal(validateFlow(staleFab).ok, false);

  const missingFiles = structuredClone(complete);
  delete missingFiles.files;
  assert.equal(validateFlow(missingFiles).ok, false);

  const badHash = structuredClone(complete);
  badHash.files![0]!.sha256 = 'not-a-sha256';
  assert.equal(validateFlow(badHash).ok, false);
});

test('attachFlow 保留 eda.lastRun 和未知同级字段且不改输入', () => {
  const flow = initialFlow();
  const design = {
    eda: { sessionId: 's1', lastRun: { old: true }, unknownEda: 7 },
    custom: { keep: true },
  };
  const before = structuredClone(design);
  const attached = attachFlow(design, flow);
  assert.deepEqual(design, before, '不能原地修改旧 design');
  assert.deepEqual(attached.eda, design.eda);
  assert.deepEqual(attached.custom, design.custom);
  assert.deepEqual(attached.workflow, flow);
  assert.notEqual(attached.workflow, flow, '返回状态也应复制');
});

test('会话保存重开时 workflow 与旧 lastRun 快照互不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-workflow-state-'));
  try {
    const session = Session.create(dir);
    const flow = initialFlow();
    session.state.design = attachFlow(session.state.design, flow);
    saveSnapshot(session.state, {
      at: '2026-12-14T00:00:00.000Z',
      goal: '旧运行进度',
      endedBy: 'budget',
      report: { headline: '旧进度', done: [], remaining: ['继续'], nextAction: '继续' },
    });
    session.state.design = attachFlow(session.state.design, {
      ...flow,
      nextSeq: 1,
      pending: {
        seq: 0,
        version: 0,
        action: { stage: 'PROJECT', tool: 'eda_project', input: { fresh: true } },
      },
    });
    session.save();

    const reopened = Session.open(dir);
    const read = readFlow(reopened.state.design);
    assert.equal(read.ok, true);
    assert.equal(read.ok && read.value?.nextSeq, 1);
    assert.equal(loadSnapshot(reopened.state)?.goal, '旧运行进度');
    const eda = (reopened.state.design as { eda: Record<string, unknown> }).eda;
    assert.ok(eda.lastRun);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏状态读取失败且不修改输入对象', () => {
  const bad = { workflow: { ...initialFlow(), schema: 2 }, keep: 'value' };
  const snapshot = structuredClone(bad);
  const read = readFlow(bad);
  assert.equal(read.ok, false);
  assert.deepEqual(bad, snapshot);
});
