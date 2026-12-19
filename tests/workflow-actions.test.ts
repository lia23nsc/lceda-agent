import assert from 'node:assert/strict';
import test from 'node:test';
import {
  begin,
  block,
  createFlow,
  settle,
  type Action,
  type FlowState,
} from '../src/agent/workflow-state.ts';
import {
  checkAction, expectedNets,
  nextAction,
  referenceSpec,
} from '../src/design/recipes/usb-c-power.ts';
import { fixtureNets, fixtureSteps, type FixtureStep } from './fixtures/typec-workflow.ts';

function initial(): FlowState {
  const result = createFlow({
    taskId: 'recipe-task',
    modelId: 'fixture',
    spec: referenceSpec(),
    maxSteps: 24,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function actionFor(state: FlowState, fixture: FixtureStep): Action {
  const result = nextAction(state, fixture.action.stage === 'WIRE'
    ? { nets: structuredClone(fixtureNets) }
    : undefined);
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function advance(state: FlowState, fixture: FixtureStep): FlowState {
  const action = actionFor(state, fixture);
  const begun = begin(state, action);
  assert.equal(begun.ok, true);
  if (!begun.ok) throw new Error(begun.error.message);
  const pending = begun.value.pending!;
  const settled = settle(begun.value, {
    seq: pending.seq,
    version: pending.version,
    result: { ok: true, data: structuredClone(fixture.data) },
    ...(fixture.project ? { project: structuredClone(fixture.project) } : {}),
  });
  assert.equal(settled.ok, true, settled.ok ? '' : `${settled.error.code}: ${settled.error.message}`);
  if (!settled.ok) throw new Error(settled.error.message);
  return settled.value;
}

function advanceThrough(count: number): FlowState {
  let state = initial();
  for (let index = 0; index < count; index++) state = advance(state, fixtureSteps[index]!);
  return state;
}

test('referenceSpec 每次返回独立值', () => {
  const first = referenceSpec();
  const second = referenceSpec();
  first.preferences.push('compact');
  first.lockedParts.usb = 'C999';
  assert.deepEqual(second.preferences, []);
  assert.equal(second.lockedParts.usb, 'C456012');
});

test('所有固定阶段只生成迁移表规定的参数', () => {
  let state = initial();
  const seen: Action[] = [];
  for (const fixture of fixtureSteps) {
    const action = actionFor(state, fixture);
    seen.push(structuredClone(action));
    state = advance(state, fixture);
  }
  assert.equal(seen.length, 16);
  assert.deepEqual(seen[0], {
    stage: 'PROJECT', tool: 'eda_project', input: { fresh: true },
  });
  assert.deepEqual(seen[1]?.input, { keyword: 'C456012 C269716 C124375' });
  assert.deepEqual(seen[2]?.input, { lcscs: ['C456012', 'C269716', 'C124375'] });
  assert.deepEqual(seen[3], {
    stage: 'PLACE',
    tool: 'eda_place',
    role: 'usb',
    input: { lcsc: 'C456012', designator: 'J1', x: 620, y: 500 },
  });
  const wireInput = seen[7]?.input as { nets: typeof fixtureNets; powerSymbols: boolean };
  assert.equal(wireInput.powerSymbols, true);
  assert.deepEqual(wireInput.nets.map((net) => net.name), ['VBUS_5V', 'GND', 'CC1', 'CC2']);
  assert.deepEqual(wireInput.nets[1]?.pins, ['J1.A12', 'J1.B12', 'P1.2', 'R1.2', 'R2.2']);
  assert.deepEqual(seen[10]?.input, { width: 1150, height: 1100 });
  assert.deepEqual(seen[12]?.input, { engine: 'official', rulesPreset: 'fine', skipNets: [], straightExits:true });
  assert.deepEqual(seen[14]?.input, {});
  assert.deepEqual(seen[15]?.input, {});
  assert.equal(state.status, 'done');
});

test('相同状态和合法提案得到同一动作，乱序仍归一化', () => {
  const state = advanceThrough(7);
  const shuffled = [...structuredClone(fixtureNets)].reverse().map((net) => ({
    name: net.name,
    pins: [...net.pins].reverse(),
  }));
  const first = nextAction(state, { nets: fixtureNets });
  const second = nextAction(state, { nets: shuffled });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) assert.deepEqual(first.value, second.value);
});

test('位号变化和 USB 引脚顺序变化仍按真实角色引脚生成网络', () => {
  const state = advanceThrough(7);
  state.placed.usb!.designator = 'J9';
  state.placed.usb!.pins.reverse();
  const result = nextAction(state, {
    nets: [
      { name: 'VBUS_5V', pins: ['J9.A9', 'J9.B9', 'P1.1'] },
      { name: 'GND', pins: ['J9.A12', 'J9.B12', 'P1.2', 'R1.2', 'R2.2'] },
      { name: 'CC1', pins: ['J9.A5', 'R1.1'] },
      { name: 'CC2', pins: ['J9.B5', 'R2.1'] },
    ],
  });
  assert.equal(result.ok, true, result.ok ? '' : result.error.message);
});

test('错误连线提案均不得到可执行写入', () => {
  const state = advanceThrough(7);
  const base = structuredClone(fixtureNets);
  const cases: unknown[] = [
    { nets: base.map((net) => net.name === 'VBUS_5V' ? { ...net, pins: ['J1.A9', 'P1.1'] } : net) },
    { nets: base.map((net) => net.name === 'GND' ? { ...net, pins: net.pins.filter(pin => pin !== 'J1.B12') } : net) },
    { nets: base.map((net) => net.name === 'VBUS_5V'
      ? { ...net, pins: ['J1.A9', 'J1.B9', 'P1.2'] }
      : net.name === 'GND' ? { ...net, pins: net.pins.map(pin => pin === 'P1.2' ? 'P1.1' : pin) } : net) },
    { nets: base.map((net) => net.name === 'CC1' ? { ...net, pins: ['J1.A5', 'R1.1', 'J1.B5'] } : net) },
    { nets: base.map((net) => net.name === 'CC1' ? { ...net, pins: ['J1.A5', 'J1.A5'] } : net) },
    { nets: base.map((net) => net.name === 'CC2' ? { ...net, pins: ['J1.UNKNOWN', 'R2.1'] } : net) },
    { nets: base.slice(0, 3) },
    { nets: [...base, { name: 'EXTRA', pins: ['J1.A9', 'P1.1'] }] },
    { nets: base, force: true },
    { nets: base.map((net) => ({ ...net, extra: true })) },
  ];
  for (const proposal of cases) {
    const result = nextAction(state, proposal);
    assert.equal(result.ok, false, JSON.stringify(proposal));
    assert.equal(result.ok === false && result.error.code, 'INVALID_INPUT');
  }
});

test('checkAction 独立拒绝额外字段、错误工具和错误规格', () => {
  const state = initial();
  const legal = nextAction(state);
  assert.equal(legal.ok, true);
  if (!legal.ok) return;
  assert.equal(checkAction(state, legal.value).ok, true);
  assert.equal(checkAction(state, {
    ...legal.value,
    input: { ...legal.value.input, force: true },
  }).ok, false);
  assert.equal(checkAction(state, {
    ...legal.value,
    tool: 'eda_fab',
  }).ok, false);

  const foreignSpec = structuredClone(state);
  foreignSpec.spec.lockedParts.usb = 'C999';
  assert.equal(nextAction(foreignSpec).ok, false);
});

test('WIRE 的 checkAction 不接受模型自补 powerSymbols 或省略宿主字段', () => {
  const state = advanceThrough(7);
  const valid = nextAction(state, { nets: fixtureNets });
  assert.equal(valid.ok, true);
  if (!valid.ok) return;
  assert.equal(checkAction(state, valid.value).ok, true);
  assert.equal(checkAction(state, {
    ...valid.value,
    input: { nets: fixtureNets },
  }).ok, false);
  assert.equal(checkAction(state, {
    ...valid.value,
    input: { ...valid.value.input, force: true },
  }).ok, false);
});

test('终态、阻塞态和待决态没有可用动作', () => {
  const done = advanceThrough(16);
  assert.equal(nextAction(done).ok, false);

  const blocked = block(initial(), { code: 'X', message: 'stopped' });
  assert.equal(nextAction(blocked).ok, false);

  const pending = begin(initial(), {
    stage: 'PROJECT', tool: 'eda_project', input: { fresh: true },
  });
  assert.equal(pending.ok, true);
  if (pending.ok) {
    const result = nextAction(pending.value);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, 'WORKFLOW_RECONCILE_REQUIRED');
  }
});

test('reference rules accept reordered signals and only 7=EH as an extra pin', () => {
  const state = advanceThrough(7);
  const pins = state.placed.usb!.pins;
  pins.reverse();
  pins.push({ ...pins[0]!, number: '7', name: 'EH' });
  const generated = expectedNets(state);
  assert.equal(generated.ok, true);
  if (generated.ok) assert.deepEqual(generated.value, fixtureNets.map(net => ({ ...net, pins: [...net.pins].sort() })));
  pins.at(-1)!.name = 'unknown';
  assert.equal(expectedNets(state).ok, false);
  pins.pop();
  pins.splice(pins.findIndex(pin => pin.number === 'A9'), 1);
  assert.equal(expectedNets(state).ok, false);
});
