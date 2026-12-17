import { AUTO_ID, validLdoPins } from './typec-selection.ts';
import type { PinNet } from '../../lceda/schematic-netlist.ts';
import {
  rolesFor,
  begin,
  validateFlow,
  type Action,
  type Check,
  type FlowState,
  type Role,
  type SpecV1,
} from '../../agent/workflow-state.ts';

const PARTS: Record<Role, { designator: string; x: number; y: number }> = {
  usb: { designator: 'J1', x: 620, y: 500 },
  cc1: { designator: 'R1', x: 320, y: 650 },
  cc2: { designator: 'R2', x: 320, y: 300 },
  limit: { designator:'R3', x:950, y:650 },
  aux: {designator:'P2', x:100, y:200},
  ldo: {designator:'U1', x:320, y:1000},
  outCap: {designator:'C2', x:100, y:850},
  filterCap: { designator:'C1', x:620, y:850 },
  led: { designator:'D1', x:950, y:300 },
  output: { designator: 'P1', x: 100, y: 500 },
};

const FIXED_ACTIONS: Partial<Record<Action['stage'], Omit<Action, 'stage' | 'tool'>>> = {
  PROJECT: { input: { fresh: true } },
  SEARCH: { input: {} },
  FOOTPRINT: { input: {} },
  SCH_REVIEW: { input: { scope: 'sch' } },
  SYNC: { input: { resetTraces: true } },
  OUTLINE: { input: { width: 1150, height: 1100 } },
  LAYOUT: { input: { engine: 'cluster', gap: 120 } },
  ROUTE: { input: { engine: 'official', rulesPreset: 'fine', skipNets: [] } },
  PCB_REVIEW: { input: { scope: 'pcb' } },
  FAB: { input: {} },
  VERIFY: { input: {} },
};

const TOOL: Record<Action['stage'], string> = {
  PROJECT: 'eda_project',
  SEARCH: 'eda_search',
  FOOTPRINT: 'eda_check_footprint',
  PLACE: 'eda_place',
  WIRE: 'eda_wiring',
  SCH_REVIEW: 'eda_review',
  SYNC: 'eda_pcb_sync',
  OUTLINE: 'eda_pcb_outline',
  LAYOUT: 'eda_pcb_layout',
  ROUTE: 'eda_pcb_route',
  PCB_REVIEW: 'eda_review',
  FAB: 'eda_fab',
  VERIFY: 'local_verify',
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const item = record(value);
  if (item) {
    return `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${stable(item[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function exact(left: unknown, right: unknown): boolean {
  return stable(left) === stable(right);
}

function failure(code: string, message: string): Check<never> {
  return { ok: false, error: { code, message } };
}

function validPins(placement: FlowState['placed'][Role]): boolean {
  return Boolean(placement &&
    placement.pins.length > 0 &&
    placement.pins.every((pin) => pin.number.trim() !== '' && typeof pin.name === 'string'));
}

function uniqueBy(pins: Array<{ number: string; name: string }>, name: string): string | null {
  const matches = pins.filter((pin) => pin.name === name);
  return matches.length === 1 ? matches[0]!.number : null;
}

export function expectedNets(state: FlowState): Check<PinNet[]> {
  const usb = state.placed.usb;
  const cc1 = state.placed.cc1;
  const cc2 = state.placed.cc2;
  const output = state.placed.output;
  if (!validPins(usb) || !validPins(cc1) || !validPins(cc2) || !validPins(output)) {
    return failure('WORKFLOW_EVIDENCE_MISSING', 'WIRE 前必须存在四件及非空引脚');
  }
  const usbC = usb!;
  const cc1C = cc1!;
  const cc2C = cc2!;
  const outputC = output!;
  const signalPins = usbC.pins
    .filter(pin => !(pin.number === '7' && pin.name === 'EH'))
    .map(pin => pin.number + '=' + pin.name).sort();
  if (!exact(signalPins, ['A12=GND', 'A5=CC1', 'A9=VBUS', 'B12=GND', 'B5=CC2', 'B9=VBUS']) ||
      usbC.pins.length > 7 || [cc1C, cc2C, outputC].some(part => part.pins.length !== 2)) {
    return failure('WORKFLOW_EVIDENCE_MISSING', 'Unexpected reference pin inventory');
  }
  const vbusPins = usbC.pins.filter((pin) => pin.name === 'VBUS').map((pin) => pin.number);
  const gndPins = usbC.pins.filter((pin) => pin.name === 'GND').map((pin) => pin.number);
  const usbCc1 = uniqueBy(usbC.pins, 'CC1');
  const usbCc2 = uniqueBy(usbC.pins, 'CC2');
  const output1 = outputC.pins.find((pin) => pin.number === '1');
  const output2 = outputC.pins.find((pin) => pin.number === '2');
  const cc1One = cc1C.pins.find((pin) => pin.number === '1');
  const cc1Two = cc1C.pins.find((pin) => pin.number === '2');
  const cc2One = cc2C.pins.find((pin) => pin.number === '1');
  const cc2Two = cc2C.pins.find((pin) => pin.number === '2');
  if (vbusPins.length === 0 || gndPins.length === 0 || !usbCc1 || !usbCc2 ||
    !output1 || !output2 || !cc1One || !cc1Two || !cc2One || !cc2Two) {
    return failure('WORKFLOW_EVIDENCE_MISSING', '四件实际引脚无法建立 E3 四网');
  }
  const ref = (placement: NonNullable<FlowState['placed'][Role]>, number: string): string =>
    `${placement.designator}.${number}`;
  const supply: string[] = [], ground: string[] = [], branch: PinNet[] = [];
  if(state.spec.auxMa) {
    const aux=state.placed.aux;
    if(!aux || aux.designator!=='P2' || !exact(aux.pins.map(p=>p.number).sort(),['1','2']))
      return failure('WORKFLOW_EVIDENCE_MISSING','Missing 5V output');
    supply.push(ref(aux,'1'));
    ground.push(ref(aux,'2'));
  }
  if (state.spec.regulatedMv) {
    const {ldo,outCap}=state.placed;
    if (!ldo || ldo.designator!=='U1' || !validLdoPins(ldo.pins.map(p=>p.number+'='+p.name)) ||
        !outCap || outCap.designator!=='C2' || !exact(outCap.pins.map(p=>p.number).sort(),['1','2']))
      return failure('WORKFLOW_EVIDENCE_MISSING','Invalid regulator pins');
    supply.push(ref(ldo,'3'));
    ground.push(ref(ldo,'1'),ref(outCap,'2'));
    branch.push({name:'3V3',pins:[ref(ldo,'2'),ref(outCap,'1'),ref(outputC,'1')].sort()});
  } else supply.push(ref(outputC,'1'));
  if (state.spec.filterCap?.value || state.spec.regulatedMv) {
    const cap = state.placed.filterCap;
    if (!cap || cap.designator!=='C1' || !exact(cap.pins.map(p=>p.number).sort(),['1','2']))
      return failure('WORKFLOW_ACTION_DENIED','Missing filter capacitor pins');
    supply.push(ref(cap,'1'));
    ground.push(ref(cap,'2'));
  }
  if (state.spec.indicator?.value) {
    const {limit,led} = state.placed;
    const anode = led && uniqueBy(led.pins,'+');
    const cathode = led && uniqueBy(led.pins,'-');
    if (!limit || !led || !anode || !cathode ||
        !exact(led.pins.map(p=>p.number).sort(),['1','2']) ||
        !exact(limit.pins.map(p=>p.number).sort(),['1','2']))
      return failure('WORKFLOW_EVIDENCE_MISSING','Missing LED polarity or series resistor');
    supply.push(ref(limit,'1'));
    ground.push(ref(led,cathode));
    branch.push({name:'LED_A',pins:[ref(limit,'2'),ref(led,anode)].sort()});
  }
  return {
    ok: true,
    value: [
      {
        name: 'VBUS_5V',
        pins: [...vbusPins.map((pin) => ref(usbC, pin)), ...supply].sort(),
      },
      {
        name: 'GND',
        pins: [
          ...gndPins.map((pin) => ref(usbC, pin)),
          ref(outputC, '2'),
          ref(cc1C, '2'),
          ref(cc2C, '2'), ...ground,
        ].sort(),
      },
      { name: 'CC1', pins: [ref(usbC, usbCc1), ref(cc1C, '1')].sort() },
      { name: 'CC2', pins: [ref(usbC, usbCc2), ref(cc2C, '1')].sort() },
      ...branch,
    ],
  };
}

function validateProposal(value: unknown, expected: PinNet[]): Check<PinNet[]> {
  const proposal = record(value);
  if (!proposal || !exact(Object.keys(proposal).sort(), ['nets'])) {
    return failure('INVALID_INPUT', 'WIRE 提案只能包含 nets');
  }
  if (!Array.isArray(proposal.nets) || proposal.nets.length !== expected.length) {
    return failure('INVALID_INPUT', 'nets 数量与配方不一致');
  }
  const names = new Set<string>();
  const endpoints = new Set<string>();
  const actual: PinNet[] = [];
  for (const raw of proposal.nets) {
    const net = record(raw);
    if (!net || !exact(Object.keys(net).sort(), ['name', 'pins']) ||
      typeof net.name !== 'string' || !Array.isArray(net.pins) ||
      !net.pins.every((pin) => typeof pin === 'string' && pin.length > 0)) {
      return failure('INVALID_INPUT', '每个网络只能包含 name 和非空 pins');
    }
    if (names.has(net.name)) return failure('INVALID_INPUT', `网络名重复：${net.name}`);
    names.add(net.name);
    const pins = [...net.pins] as string[];
    if (new Set(pins).size !== pins.length) {
      return failure('INVALID_INPUT', `网络 ${net.name} 含重复端点`);
    }
    for (const pin of pins) {
      if (endpoints.has(pin)) return failure('INVALID_INPUT', `端点 ${pin} 跨网或重复使用`);
      endpoints.add(pin);
    }
    actual.push({ name: net.name, pins: [...pins].sort() });
  }
  const byName = new Map(actual.map((net) => [net.name, net.pins]));
  for (const net of expected) {
    if (!exact(byName.get(net.name), net.pins)) {
      return failure('INVALID_INPUT', `网络 ${net.name} 的成员不符合 E3`);
    }
  }
  return { ok: true, value: structuredClone(expected) };
}

export function referenceSpec(): SpecV1 {
  return {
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
  };
}

export function nextAction(state: FlowState, proposal?: unknown): Check<Action> {
  const checked = validateFlow(state);
  if (!checked.ok) return checked;
  const current = checked.value;
  const approved = referenceSpec();
  const parts = current.spec.lockedParts;
  const codes = [parts.usb, parts.cc1, parts.output];
  if (current.modelId === AUTO_ID) {
    if (current.spec.regulatedMv) {
      approved.regulatedMv={value:3300,source:'user'};
      approved.currentMa=current.spec.currentMa;
      if (current.spec.auxMa) {
        approved.auxMa=current.spec.auxMa;
        if(parts.aux!==parts.output) return failure('WORKFLOW_ACTION_DENIED','Header mismatch');
      }
      if (parts.filterCap!==parts.outCap) return failure('WORKFLOW_ACTION_DENIED','Capacitor mismatch');
      codes.push(parts.ldo,parts.filterCap);
    }
    if (current.spec.filterCap?.value) {
      approved.filterCap={value:true,source:'user'};
      if (!current.spec.regulatedMv) codes.push(parts.filterCap);
    }
    if (current.spec.indicator?.value) {
      approved.indicator={value:true,source:'user'};
      codes.push(parts.limit,parts.led);
    }
    if (current.spec.voltageMv.source === 'user') {
      for (const key of ['voltageMv','dataTransfer','powerDelivery','output'] as const)
        approved[key].source = 'user';
      approved.preferences = current.spec.preferences;
    }
    if (current.stage === 'PROJECT') approved.lockedParts = {};
    else if (codes.every(Boolean) && parts.cc1 === parts.cc2 && new Set(codes).size === codes.length) approved.lockedParts = parts;
    else return failure('WORKFLOW_ACTION_DENIED', 'Missing selection');
  }
  if (!exact(current.spec, approved)) {
    return failure('WORKFLOW_ACTION_DENIED', '当前规格不是指定 Type-C 参考规格');
  }
  if (current.status !== 'running') return failure('WORKFLOW_ACTION_DENIED', '当前状态不允许执行动作');
  if (current.pending) return failure('WORKFLOW_RECONCILE_REQUIRED', '存在未结动作');
  if (current.stage === 'DONE') return failure('WORKFLOW_ACTION_DENIED', '任务已结束');

  let action: Action;
  if (current.stage === 'PLACE') {
    const role = rolesFor(current.spec).find((candidate) => !current.placed[candidate]);
    if (!role) return failure('WORKFLOW_ACTION_DENIED', '全部角色均已放置');
    const part = PARTS[role];
    action = {
      stage: 'PLACE',
      tool: TOOL.PLACE,
      role,
      input: { lcsc: parts[role]!, designator: part.designator, x: part.x, y: part.y },
    };
  } else if (current.stage === 'WIRE') {
    const expected = expectedNets(current);
    if (!expected.ok) return expected;
    const nets = validateProposal(proposal, expected.value);
    if (!nets.ok) return nets;
    action = {
      stage: 'WIRE',
      tool: TOOL.WIRE,
      input: { nets: nets.value, powerSymbols: true },
    };
  } else {
    const fixed = FIXED_ACTIONS[current.stage];
    if (!fixed) return failure('WORKFLOW_ACTION_DENIED', `阶段 ${current.stage} 没有参考动作`);
    action = {
      stage: current.stage,
      tool: TOOL[current.stage],
      // Reserve clearance around the USB shell through-holes on the regulated board.
      input: current.stage === 'LAYOUT' && current.spec.regulatedMv ? {engine:'cluster',gap:240,regulatorGroup:true} :
        current.stage === 'ROUTE' && current.spec.regulatedMv ? {...fixed.input,straightExits:true} :
        current.stage === 'SEARCH' ? { keyword: codes.join(' ') } :
        current.stage === 'FOOTPRINT' ? { lcscs: codes } : structuredClone(fixed.input),
    };
  }

  const permitted = begin(current, action);
  return permitted.ok
    ? { ok: true, value: action }
    : permitted;
}

export function checkAction(state: FlowState, action: Action): Check<true> {
  const proposal = action.stage === 'WIRE' && record(action.input)
    ? { nets: action.input.nets }
    : undefined;
  const expected = nextAction(state, proposal);
  if (!expected.ok) return expected;
  if (!exact(action, expected.value)) {
    return failure('WORKFLOW_ACTION_DENIED', '动作与当前阶段唯一许可的参数不一致');
  }
  return { ok: true, value: true };
}
