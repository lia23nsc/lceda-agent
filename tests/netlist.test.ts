import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildNetlist } from '../src/kernel/netlist/index.ts';
import { runErc } from '../src/kernel/checker/erc.ts';
import type { Netlist, Net, PinRef } from '../src/kernel/netlist/index.ts';

// ---------------------------------------------------------------------------
// 构造 eprj3 片段的小工具
// ---------------------------------------------------------------------------

const CLIENT = '1f0f511a4641034c';

function head(docType: string, uuid: string): string {
  return `{"type":"DOCHEAD","ticket":1}||{"docType":"${docType}","client":"${CLIENT}","uuid":"${uuid}","updateTime":1700000000000,"version":"1700000000000"}|`;
}

function meta(payload: Record<string, unknown>, ticket = 2): string {
  return `{"type":"META","id":"META","ticket":${ticket}}||${JSON.stringify(payload)}|`;
}

function atom(type: string, id: string, payload: unknown, ticket: number): string {
  return `{"type":"${type}","id":"${id}","ticket":${ticket}}||${JSON.stringify(payload)}|`;
}

type PinSpec = { number: string; name: string; type: string; x: number; y: number };

/** 生成一个 SYMBOL 文档：PART + 若干 PIN（含类型 ATTR） */
function symbolDoc(uuid: string, title: string, pins: PinSpec[]): string {
  const lines = [head('SYMBOL', uuid), meta({ title, description: '', tags: [], source: '', docType: 'SYMBOL' })];
  lines.push(`{"type":"CANVAS","id":"CANVAS","ticket":3}||{"originX":0,"originY":0}|`);
  lines.push(atom('PART', 'part1', { title: `${title}.1` }, 4));
  let t = 5;
  for (const p of pins) {
    const pinId = `pin${p.number}`;
    lines.push(atom('PIN', pinId, { locked: false, zIndex: 1, display: true, x: p.x, y: p.y, length: 10, rotation: 0, color: null, pinShape: 'NONE' }, t++));
    const base = { parentId: pinId, keyVisible: true, valueVisible: true, rotation: 0, color: null, fillColor: null, fontFamily: null, fontSize: null, underline: false, italic: false, fontWeight: null, align: 'LEFT_BOTTOM', x: p.x, y: p.y };
    lines.push(atom('ATTR', `${pinId}n`, { ...base, key: 'Pin Number', value: p.number, zIndex: 10 }, t++));
    lines.push(atom('ATTR', `${pinId}m`, { ...base, key: 'Pin Name', value: p.name, zIndex: 11 }, t++));
    lines.push(atom('ATTR', `${pinId}t`, { ...base, key: 'Pin Type', value: p.type, zIndex: 12 }, t++));
  }
  return lines.join('\n');
}

type CompSpec = { refdes: string; symbolUuid: string; x: number; y: number; rotation?: number };
type WireSpec = { id: string; from: [number, number]; to: [number, number]; netName?: string };

/** 生成 SCH_PAGE 文档：若干 COMPONENT + 导线 */
function sheetDoc(uuid: string, comps: CompSpec[], wires: WireSpec[]): string {
  const lines = [head('SCH_PAGE', uuid), meta({ schematic: 'sch1', title: 'Page', source: '', zIndex: 0 })];
  lines.push(`{"type":"CANVAS","id":"CANVAS","ticket":3}||{"originX":0,"originY":0}|`);
  let t = 4;
  for (const c of comps) {
    const compId = `comp${c.refdes}`;
    const ref = (uuid2: string, name: string) => JSON.stringify({ uuid: uuid2, name, source: '' });
    lines.push(
      atom('COMPONENT', compId, {
        zIndex: 5,
        partId: 'part1',
        x: c.x,
        y: c.y,
        rotation: c.rotation ?? 0,
        isMirror: false,
        attrs: {
          DeviceName: ref('', ''),
          Devices: '[]',
          FootprintName: ref('', ''),
          Footprints: '[]',
          SymbolName: ref(c.symbolUuid, 'sym'),
          Symbols: '[]',
        },
      }, t++),
    );
    lines.push(
      atom('ATTR', `des${c.refdes}`, {
        parentId: compId, keyVisible: true, valueVisible: true, rotation: 0, color: null, fillColor: null,
        fontFamily: null, fontSize: null, underline: false, italic: false, fontWeight: null,
        align: 'LEFT_BOTTOM', x: c.x, y: c.y + 50, zIndex: 6, key: 'Designator', value: c.refdes,
      }, t++),
    );
  }
  for (const w of wires) {
    lines.push(atom('WIRE', w.id, { locked: false, zIndex: 1 }, t++));
    lines.push(
      atom('LINE', `${w.id}L`, {
        lineGroup: w.id, startX: w.from[0], startY: w.from[1], endX: w.to[0], endY: w.to[1],
        strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null,
      }, t++),
    );
    if (w.netName) {
      lines.push(
        atom('ATTR', `${w.id}N`, {
          parentId: w.id, key: 'NET', value: w.netName, keyVisible: false, valueVisible: true,
          rotation: 0, color: null, fillColor: null, fontFamily: null, fontSize: null,
          underline: false, italic: false, fontWeight: null, align: 'LEFT_BOTTOM',
          x: w.from[0], y: w.from[1], zIndex: 3,
        }, t++),
      );
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 网表推导
// ---------------------------------------------------------------------------

test('两个器件的引脚被导线连上 → 同一网络', () => {
  const symA = symbolDoc('symA', 'A', [{ number: '1', name: 'OUT', type: 'OUTPUT', x: 0, y: 0 }]);
  const symB = symbolDoc('symB', 'B', [{ number: '1', name: 'IN', type: 'INPUT', x: 0, y: 0 }]);
  // 两个元件都在 (0,0)，导线也经过 (0,0)
  const sheet = sheetDoc('sheet1', [
    { refdes: 'U1', symbolUuid: 'symA', x: 0, y: 0 },
    { refdes: 'U2', symbolUuid: 'symB', x: 0, y: 0 },
  ], [{ id: 'w1', from: [0, 0], to: [0, 0] }]);

  const nl = buildNetlist([symA, symB, sheet].join('\n'));
  assert.equal(nl.stats.components, 2);
  assert.equal(nl.allPins.length, 2);
  const multi = nl.nets.filter((n) => n.pins.length > 1);
  assert.equal(multi.length, 1, `应有 1 个多引脚网络，实际 ${multi.length}`);
  assert.equal(multi[0]!.pins.length, 2);
});

test('网络标签给网络命名', () => {
  const sym = symbolDoc('symA', 'A', [{ number: '1', name: 'VIN', type: 'POWER', x: 0, y: 0 }]);
  const sheet = sheetDoc('sheet1', [{ refdes: 'U1', symbolUuid: 'symA', x: 0, y: 0 }], [
    { id: 'w1', from: [0, 0], to: [100, 0], netName: 'VCC_3V3' },
  ]);
  const nl = buildNetlist([sym, sheet].join('\n'));
  assert.ok(nl.nets.some((n) => n.name === 'VCC_3V3' && n.nameSource === 'label'));
});

test('未连线的引脚单独成网并命名 N$k', () => {
  const sym = symbolDoc('symA', 'A', [
    { number: '1', name: 'A', type: 'PASSIVE', x: 0, y: 0 },
    { number: '2', name: 'B', type: 'PASSIVE', x: 100, y: 0 },
  ]);
  const sheet = sheetDoc('sheet1', [{ refdes: 'R1', symbolUuid: 'symA', x: 0, y: 0 }], []);
  const nl = buildNetlist([sym, sheet].join('\n'));
  assert.equal(nl.nets.length, 2);
  assert.ok(nl.nets.every((n) => n.name.startsWith('N$')));
  assert.ok(nl.nets.every((n) => n.pins.length === 1));
});

test('容差内视为同一点（0.5 单位）', () => {
  const sym = symbolDoc('symA', 'A', [{ number: '1', name: 'A', type: 'PASSIVE', x: 0, y: 0 }]);
  const sheet = sheetDoc('sheet1', [{ refdes: 'R1', symbolUuid: 'symA', x: 0, y: 0 }], [
    { id: 'w1', from: [0.3, 0.2], to: [100, 0] },
  ]);
  const nl = buildNetlist([sym, sheet].join('\n'));
  assert.equal(nl.nets.filter((n) => n.pins.length >= 1).length, 1);
});

// ---------------------------------------------------------------------------
// ERC 规则
// ---------------------------------------------------------------------------

function pin(refdes: string, num: string, type: string, name = 'P'): PinRef {
  return { refdes, pinNumber: num, pinName: name, pinType: type, at: { x: 0, y: 0 }, componentId: `c${refdes}` };
}

function netlistOf(nets: Array<{ name: string; pins: PinRef[] }>): Netlist {
  const allPins = nets.flatMap((n) => n.pins);
  return {
    nets: nets.map((n) => ({ name: n.name, nameSource: 'label' as const, pins: n.pins })) as Net[],
    allPins,
    warnings: [],
    stats: { sheets: 1, components: 1, wires: 1, segments: 1, labels: 1 },
  };
}

test('ERC：输出驱动输入 → 无错误', () => {
  const nl = netlistOf([{ name: 'SIG', pins: [pin('U1', '1', 'OUTPUT'), pin('U2', '1', 'INPUT')] }]);
  const diags = runErc(nl);
  assert.equal(diags.filter((d) => d.severity === 'error').length, 0);
});

test('ERC：输入无驱动 → ERC_UNDRIVEN_INPUT', () => {
  // 有源器件的输入脚是语义名（EN/CS/IN），无源器件才是 1/2/A/K。
  // 这个区分很关键：嘉立创把**电阻的引脚类型也标成 INPUT**，
  // 只看 pinType 会把「电阻串到 LED」的中间节点误报成无驱动输入。
  const nl = netlistOf([
    { name: 'SIG', pins: [pin('U2', '1', 'INPUT', 'EN'), pin('R1', '1', 'PASSIVE', '1')] },
  ]);
  const diags = runErc(nl);
  const hit = diags.find((d) => d.code === 'ERC_UNDRIVEN_INPUT');
  assert.ok(hit, '应报未驱动输入');
  assert.equal(hit!.severity, 'error');
});

test('ERC：纯无源网络的中间节点不报"无驱动"', () => {
  // 电阻(1/2) 与 LED(A/K) 之间的节点：没有任何驱动源是正常的
  const nl = netlistOf([
    { name: 'LED_MID', pins: [pin('R1', '2', 'INPUT', '2'), pin('D1', '1', 'PASSIVE', 'A')] },
  ]);
  assert.equal(
    runErc(nl).some((d) => d.code === 'ERC_UNDRIVEN_INPUT'),
    false,
    '无源拓扑不该报未驱动输入',
  );
});

test('ERC：两个输出直连 → ERC_OUTPUT_CONFLICT', () => {
  const nl = netlistOf([{ name: 'BUS', pins: [pin('U1', '1', 'OUTPUT'), pin('U2', '1', 'OUTPUT')] }]);
  assert.ok(runErc(nl).some((d) => d.code === 'ERC_OUTPUT_CONFLICT'));
});

test('ERC：电源与地同网 → ERC_POWER_SHORT', () => {
  const nl = netlistOf([{ name: 'X', pins: [pin('U1', '1', 'POWER', 'VCC'), pin('U1', '2', 'GROUND', 'GND')] }]);
  const diags = runErc(nl);
  assert.ok(diags.some((d) => d.code === 'ERC_POWER_SHORT'));
});

test('ERC：单引脚网络 → ERC_SINGLE_PIN_NET（电源脚除外）', () => {
  const nl = netlistOf([
    { name: 'TP1', pins: [pin('U1', '1', 'PASSIVE')] },
    { name: 'GND', pins: [pin('U1', '2', 'GROUND', 'GND')] },
  ]);
  const diags = runErc(nl);
  assert.equal(diags.filter((d) => d.code === 'ERC_SINGLE_PIN_NET').length, 1);
});

test('ERC：开漏无上拉 → ERC_NO_PULLUP', () => {
  const nl = netlistOf([
    { name: 'SDA', pins: [pin('U1', '1', 'OPEN_COLLECTOR'), pin('U2', '1', 'BIDIRECTIONAL')] },
  ]);
  assert.ok(runErc(nl).some((d) => d.code === 'ERC_NO_PULLUP'));
});

test('ERC：开漏但网络上有电源脚（上拉到位）→ 不报', () => {
  const nl = netlistOf([
    { name: 'SDA', pins: [pin('U1', '1', 'OPEN_COLLECTOR'), pin('R1', '2', 'POWER', 'VCC')] },
  ]);
  assert.equal(runErc(nl).some((d) => d.code === 'ERC_NO_PULLUP'), false);
});
