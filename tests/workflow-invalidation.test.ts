import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_STAGES,
  STAGES,
  TOOL_BY_STAGE,
  begin,
  block,
  createFlow,
  validateFlow,
  type ActiveStage,
  type FlowState,
  type Placement,
  type Role,
} from '../src/agent/workflow-state.ts';

const sampleSpec = {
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

const placements = (): Partial<Record<Role, Placement>> => ({
  usb: {
    role: 'usb', lcsc: 'C456012', deviceName: 'USB-C', componentId: 'usb-id', designator: 'J1',
    pins: [{ number: 'A9', name: 'VBUS' }, { number: 'A12', name: 'GND' },
      { number: 'A5', name: 'CC1' }, { number: 'B5', name: 'CC2' }],
  },
  cc1: {
    role: 'cc1', lcsc: 'C269716', deviceName: '5.1k', componentId: 'cc1-id', designator: 'R1',
    pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
  },
  cc2: {
    role: 'cc2', lcsc: 'C269716', deviceName: '5.1k', componentId: 'cc2-id', designator: 'R2',
    pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
  },
  output: {
    role: 'output', lcsc: 'C124375', deviceName: '2P', componentId: 'out-id', designator: 'P1',
    pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
  },
});

const nets = [
  { name: 'VBUS_5V', pins: ['J1.A9', 'P1.1'] },
  { name: 'GND', pins: ['J1.A12', 'P1.2', 'R1.2', 'R2.2'] },
  { name: 'CC1', pins: ['J1.A5', 'R1.1'] },
  { name: 'CC2', pins: ['J1.B5', 'R2.1'] },
];

const bundle = {
  gate: { ok: true as const },
  files: [
    { kind: 'gerber' as const, path: '/fab/a.zip', bytes: 10 },
    { kind: 'bom' as const, path: '/fab/b.xlsx', bytes: 10 },
    { kind: 'pickplace' as const, path: '/fab/c.csv', bytes: 10 },
  ],
};

function initial(): FlowState {
  const result = createFlow({
    taskId: 'task',
    modelId: 'fixture',
    spec: sampleSpec,
    maxSteps: 40,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function stateAt(stage: ActiveStage, over: Partial<FlowState> = {}): FlowState {
  const flow = initial();
  const stageIndex = STAGES.indexOf(stage);
  const evidence = Object.fromEntries(
    ACTIVE_STAGES
      .filter((candidate) => STAGES.indexOf(candidate) < stageIndex)
      .map((candidate, seq) => [candidate, { seq, version: 10 }]),
  ) as FlowState['evidence'];
  const placed = stageIndex >= STAGES.indexOf('WIRE') ? placements() : {};
  const withNets = stageIndex >= STAGES.indexOf('SCH_REVIEW') ? nets : [];
  const pcbUuid = stageIndex >= STAGES.indexOf('OUTLINE') ? 'pcb-1' : undefined;
  const withBundle = stage === 'VERIFY' || over.bundle !== undefined;
  if (withBundle) evidence.FAB = { seq: 20, version: 10 };
  return {
    ...flow,
    stage,
    version: 10,
    nextSeq: 30,
    project: {
      projectId: 'project-1',
      sessionId: 'session-1',
      schematicUuid: 'sch-1',
      pageUuid: 'page-1',
    },
    ...(pcbUuid ? { pcbUuid } : {}),
    placed,
    nets: withNets,
    evidence,
    ...(withBundle ? { bundle: structuredClone(bundle) } : {}),
    ...over,
  };
}

test('唯一阶段工具映射覆盖全部活动阶段', () => {
  assert.deepEqual(Object.keys(TOOL_BY_STAGE), [...ACTIVE_STAGES]);
  assert.equal(TOOL_BY_STAGE.PROJECT, 'eda_project');
  assert.equal(TOOL_BY_STAGE.VERIFY, 'local_verify');
});

test('合法 PROJECT 登记增加版本和序号，且复制输入', () => {
  const flow = initial();
  const input = { fresh: true, purpose: 'reference' };
  const before = structuredClone(flow);
  const result = begin(flow, { stage: 'PROJECT', tool: 'eda_project', input });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(flow, before, 'begin 不能修改原状态');
  assert.equal(result.value.version, 1);
  assert.equal(result.value.nextSeq, 1);
  assert.equal(result.value.pending?.seq, 0);
  assert.equal(result.value.pending?.version, 1);
  input.fresh = false;
  assert.equal(result.value.pending?.action.input.fresh, true);
  assert.equal(validateFlow(result.value).ok, true);
});

test('重复登记、非 running、预算耗尽和错误工具都会被拒绝', () => {
  const pending = begin(initial(), {
    stage: 'PROJECT', tool: 'eda_project', input: { fresh: true },
  });
  assert.equal(pending.ok, true);
  if (!pending.ok) return;
  const duplicate = begin(pending.value, {
    stage: 'PROJECT', tool: 'eda_project', input: { fresh: true },
  });
  assert.equal(duplicate.ok === false && duplicate.error.code, 'WORKFLOW_RECONCILE_REQUIRED');

  const badTool = begin(initial(), { stage: 'PROJECT', tool: 'eda_search', input: {} });
  assert.equal(badTool.ok === false && badTool.error.code, 'WORKFLOW_ACTION_DENIED');

  const budget = { ...initial(), nextSeq: 3, maxSteps: 3 };
  const noBudget = begin(budget, { stage: 'PROJECT', tool: 'eda_project', input: {} });
  assert.equal(noBudget.ok === false && noBudget.error.code, 'WORKFLOW_BUDGET_EXCEEDED');

  const blocked = block(initial(), { code: 'X', message: 'stopped' });
  const denied = begin(blocked, { stage: 'PROJECT', tool: 'eda_project', input: {} });
  assert.equal(denied.ok === false && denied.error.code, 'WORKFLOW_ACTION_DENIED');
});

test('缺少前序证据、工程身份、PCB UUID 或四件实例时拒绝登记', () => {
  const searchWithoutEvidence = { ...initial(), stage: 'SEARCH' as const, project: stateAt('SEARCH').project };
  assert.equal(
    begin(searchWithoutEvidence, { stage: 'SEARCH', tool: 'eda_search', input: {} }).ok,
    false,
  );

  const search = stateAt('SEARCH');
  assert.equal(begin(search, { stage: 'SEARCH', tool: 'eda_search', input: {} }).ok, true);

  const noProject = { ...search, project: undefined };
  assert.equal(
    begin(noProject, { stage: 'SEARCH', tool: 'eda_search', input: {} }).ok,
    false,
  );

  const noPcb = stateAt('OUTLINE', { pcbUuid: undefined });
  assert.equal(
    begin(noPcb, { stage: 'OUTLINE', tool: 'eda_pcb_outline', input: {} }).ok,
    false,
  );

  const noPlacements = stateAt('WIRE', { placed: {} });
  assert.equal(
    begin(noPlacements, { stage: 'WIRE', tool: 'eda_wiring', input: {} }).ok,
    false,
  );
});

test('PLACE 只能按首个空缺角色登记，不能覆盖已确认角色', () => {
  const empty = stateAt('PLACE');
  const usb = begin(empty, { stage: 'PLACE', tool: 'eda_place', input: {}, role: 'usb' });
  assert.equal(usb.ok, true);

  const onePlaced = stateAt('PLACE', { placed: { usb: placements().usb } });
  assert.equal(
    begin(onePlaced, { stage: 'PLACE', tool: 'eda_place', input: {}, role: 'usb' }).ok,
    false,
  );
  const cc1 = begin(onePlaced, { stage: 'PLACE', tool: 'eda_place', input: {}, role: 'cc1' });
  assert.equal(cc1.ok, true);

  assert.equal(
    begin(stateAt('WIRE'), { stage: 'WIRE', tool: 'eda_wiring', input: {}, role: 'usb' }).ok,
    false,
  );
});

test('VERIFY 前必须有当前版本的 FAB 证据和制造包', () => {
  const staleFab = stateAt('VERIFY');
  staleFab.evidence.FAB = { seq: 20, version: 9 };
  assert.equal(
    begin(staleFab, { stage: 'VERIFY', tool: 'local_verify', input: {} }).ok,
    false,
  );

  const missingBundle = stateAt('VERIFY', { bundle: undefined });
  assert.equal(
    begin(missingBundle, { stage: 'VERIFY', tool: 'local_verify', input: {} }).ok,
    false,
  );

  const ready = stateAt('VERIFY');
  assert.equal(begin(ready, { stage: 'VERIFY', tool: 'local_verify', input: {} }).ok, true);
});

test('不同写入阶段按失效表清理事实', () => {
  const project = begin(
    { ...stateAt('SEARCH'), stage: 'PROJECT', project: undefined, evidence: {} },
    { stage: 'PROJECT', tool: 'eda_project', input: { fresh: true } },
  );
  assert.equal(project.ok, true);
  if (project.ok) {
    assert.equal(project.value.project, undefined);
    assert.deepEqual(project.value.placed, {});
    assert.deepEqual(project.value.nets, []);
    assert.equal(project.value.version, 11);
  }

  const place = begin(stateAt('PLACE', { placed: { usb: placements().usb }, nets, pcbUuid: 'old' }), {
    stage: 'PLACE', tool: 'eda_place', input: {}, role: 'cc1',
  });
  assert.equal(place.ok, true);
  if (place.ok) {
    assert.ok(place.value.placed.usb);
    assert.deepEqual(place.value.nets, []);
    assert.equal(place.value.pcbUuid, undefined);
    assert.equal(place.value.version, 11);
  }

  const wire = begin(stateAt('WIRE'), {
    stage: 'WIRE', tool: 'eda_wiring', input: { nets: [] },
  });
  assert.equal(wire.ok, true);
  if (wire.ok) {
    assert.deepEqual(wire.value.nets, []);
    assert.equal(wire.value.pcbUuid, undefined);
    assert.equal(wire.value.version, 11);
  }

  const sync = begin(stateAt('SYNC'), { stage: 'SYNC', tool: 'eda_pcb_sync', input: {} });
  assert.equal(sync.ok, true);
  if (sync.ok) {
    assert.equal(sync.value.pcbUuid, undefined);
    assert.equal(sync.value.version, 11);
  }

  for (const stage of ['OUTLINE', 'LAYOUT', 'ROUTE'] as const) {
    const result = begin(stateAt(stage), {
      stage,
      tool: TOOL_BY_STAGE[stage],
      input: {},
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.version, 11);
  }

  const fab = begin(stateAt('FAB', { bundle: structuredClone(bundle) }), {
    stage: 'FAB', tool: 'eda_fab', input: {},
  });
  assert.equal(fab.ok, true);
  if (fab.ok) {
    assert.equal(fab.value.version, 10);
    assert.equal(fab.value.bundle, undefined);
    assert.equal(fab.value.files, undefined);
  }
});

test('读操作不增加版本，跳阶段与 DONE 不回退', () => {
  for (const stage of ['SEARCH', 'FOOTPRINT', 'SCH_REVIEW', 'PCB_REVIEW'] as const) {
    const result = begin(stateAt(stage), { stage, tool: TOOL_BY_STAGE[stage], input: {} });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.version, 10);
  }
  const skipped = begin(initial(), { stage: 'SEARCH', tool: 'eda_search', input: {} });
  assert.equal(skipped.ok, false);
});

test('block 保留未决登记和原阶段', () => {
  const pending = begin(initial(), {
    stage: 'PROJECT', tool: 'eda_project', input: { fresh: true },
  });
  assert.equal(pending.ok, true);
  if (!pending.ok) return;
  const stopped = block(pending.value, { code: 'WORKFLOW_IO_FAILED', message: 'save failed' });
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.stage, 'PROJECT');
  assert.equal(stopped.pending?.seq, 0);
  assert.deepEqual(stopped.fault, { code: 'WORKFLOW_IO_FAILED', message: 'save failed' });
  assert.equal(validateFlow(stopped).ok, true);
});
