import assert from 'node:assert/strict';
import test from 'node:test';
import { tryTopology, type TplPart } from '../src/agents/topologies.ts';
import { readLocalPart } from '../src/lib/partlib/local-lib.ts';

/** 用真实本地库器件构造 PlacedPart（缺件则跳过） */
// 器件类别：真实池里有，测试里硬编码（模板必须靠它区分电阻/电容）
const CAT: Record<string, string> = {
  C9900012741: 'ldo',
  C9900014224: 'capacitor',
  C9900012828: 'capacitor',
  C2286: 'led',
  C22962: 'resistor',
  C25803: 'resistor',
  C25804: 'resistor',
};

function mk(refdes: string, lcsc: string, functionId = ''): TplPart | null {
  const part = readLocalPart(lcsc);
  return part ? { refdes, lcsc, part, functionId, category: CAT[lcsc] } : null;
}

function need(...items: Array<TplPart | null>): TplPart[] {
  const out = items.filter((x): x is TplPart => x !== null);
  return out;
}

test('拓扑模板：LDO 稳压（真实器件 C9900012741 + 两个电容）', () => {
  const ldo = mk('U1', 'C9900012741', 'f-ldo');
  const cin = mk('C1', 'C9900014224', 'f-in-cap');
  const cout = mk('C2', 'C9900012828', 'f-out-cap');
  if (!ldo || !cin || !cout) {
    console.log('  （本地库缺件，跳过）');
    return;
  }
  const hit = tryTopology([ldo, cin, cout]);
  assert.ok(hit, '应命中 LDO 模板');
  assert.equal(hit!.topology, 'ldo');

  const byName = new Map(hit!.nets.map((n) => [n.name, n.pins]));
  const vin = byName.get('VIN') ?? [];
  const vout = byName.get('VOUT') ?? [];
  const gnd = byName.get('GND') ?? [];

  // 输入：U1 的 VIN 脚 + 输入电容一脚
  assert.ok(vin.some((x) => x.startsWith('U1.')), `VIN 应含 U1：${vin.join(',')}`);
  assert.ok(vin.some((x) => x.startsWith('C1.')), `VIN 应含输入电容 C1：${vin.join(',')}`);
  // 输出：U1 的输出脚 + 输出电容一脚
  assert.ok(vout.some((x) => x.startsWith('U1.')), `VOUT 应含 U1：${vout.join(',')}`);
  assert.ok(vout.some((x) => x.startsWith('C2.')), `VOUT 应含输出电容 C2：${vout.join(',')}`);
  // 地：三个器件都有
  assert.ok(gnd.some((x) => x.startsWith('U1.')), 'GND 应含 U1');
  assert.ok(gnd.some((x) => x.startsWith('C1.')), 'GND 应含 C1');
  assert.ok(gnd.some((x) => x.startsWith('C2.')), 'GND 应含 C2');
  // EN/CE 应并进 VIN，而不是单独成网
  const enNet = hit!.nets.find((n) => /EN|CE/i.test(n.name));
  assert.equal(enNet, undefined, 'EN 不该单独成网，应并进 VIN');
});

test('拓扑模板：LED 限流（真实器件 C2286 + C22962）', () => {
  const led = mk('D1', 'C2286', 'f-led');
  const res = mk('R1', 'C22962', 'f-r-limit');
  if (!led || !res) {
    console.log('  （本地库缺件，跳过）');
    return;
  }
  const hit = tryTopology([led, res]);
  assert.ok(hit, '应命中 LED 限流模板');
  assert.equal(hit!.topology, 'led-limit');
  const byName = new Map(hit!.nets.map((n) => [n.name, n.pins]));
  const mid = byName.get('LED_A') ?? [];
  assert.equal(mid.length, 2, `LED_A 应有 2 脚：${mid.join(',')}`);
  assert.ok(mid.some((x) => x.startsWith('R1.')), 'LED_A 应含电阻一端');
  assert.ok(mid.some((x) => x.startsWith('D1.')), 'LED_A 应含 LED 阳极');
});

test('拓扑模板：电阻分压（两个真实电阻）', () => {
  const r1 = mk('R1', 'C25803', 'f-rdiv');
  const r2 = mk('R2', 'C25804', 'f-rdiv2');
  if (!r1 || !r2) {
    console.log('  （本地库缺件，跳过）');
    return;
  }
  const hit = tryTopology([r1, r2]);
  assert.ok(hit, '应命中分压模板');
  assert.equal(hit!.topology, 'divider');
  const mid = hit!.nets.find((n) => n.name === 'DIV_MID');
  assert.ok(mid, '应有 DIV_MID 网络');
  assert.equal(mid!.pins.length, 2, `中点应两端相接：${mid!.pins.join(',')}`);
});

test('拓扑模板：不认识的组合返回 null（交给 LLM）', () => {
  const cap = mk('C1', 'C9900014224');
  const res = mk('R1', 'C22962');
  if (!cap || !res) return;
  // 一个电容 + 一个电阻：不是任何已知拓扑
  assert.equal(tryTopology([cap, res]), null);
});

test('拓扑模板：空输入返回 null', () => {
  assert.equal(tryTopology([]), null);
});
test('拓扑模板：MCU 最小系统（真实 CH32V003 + 去耦电容）', () => {
  const mcu = mk('U1', 'C5346354', 'f-mcu');
  const c1 = mk('C1', 'C9900014224', 'f-decoup');
  const c2 = mk('C2', 'C9900012828', 'f-decoup2');
  if (!mcu || !c1 || !c2) {
    console.log('  （本地库缺件，跳过）');
    return;
  }
  // 测试里补 category（真实流程从器件池查）
  mcu.category = 'mcu';
  c1.category = 'capacitor';
  c2.category = 'capacitor';

  const hit = tryTopology([mcu, c1, c2]);
  assert.ok(hit, '应命中 MCU 最小系统模板');
  assert.equal(hit!.topology, 'mcu-minimal');

  const byName = new Map(hit!.nets.map((n) => [n.name, n.pins]));
  const vcc = byName.get('VCC') ?? [];
  const gnd = byName.get('GND') ?? [];
  // VDD 脚（CH32V003 是 4 脚）应进 VCC；VSS（2 脚）应进 GND
  assert.ok(vcc.some((x) => x === 'U1.4'), `VCC 应含 U1.4(VDD)：${vcc.join(',')}`);
  assert.ok(gnd.some((x) => x === 'U1.2'), `GND 应含 U1.2(VSS)：${gnd.join(',')}`);
  // 去耦电容两端分别接到 VCC 和 GND
  assert.ok(vcc.some((x) => x.startsWith('C1.')), 'VCC 应含去耦电容');
  assert.ok(gnd.some((x) => x.startsWith('C1.')), 'GND 应含同一个去耦电容的另一端');
  // 没用到的 GPIO 标成 NC，而不是悬空
  assert.ok(hit!.nets.some((n) => n.name.startsWith('NC_U1_')), '未用脚应标 NC');
});

test('拓扑模板：USB Type-C 取电（CC 各接 5.1kΩ 下拉）', () => {
  // Type-C 连接器只能在官方库拿到（本地库没有），所以这里手工构造引脚
  const conn: TplPart = {
    refdes: 'J1',
    lcsc: 'C393939',
    category: 'usb',
    functionId: 'f-usb',
    part: {
      lcsc: 'C393939',
      text: '',
      symbolUuid: '',
      partId: '',
      footprintUuid: '',
      deviceUuid: '',
      title: 'TYPE-C16PIN',
      package: 'SMD',
      pins: [
        { number: 'A1B12', name: 'GND', type: 'PASSIVE' },
        { number: 'A4B9', name: 'VBUS', type: 'PASSIVE' },
        { number: 'A5', name: 'CC1', type: 'PASSIVE' },
        { number: 'B5', name: 'CC2', type: 'PASSIVE' },
        { number: 'A6', name: 'DP1', type: 'PASSIVE' },
        { number: '1', name: 'SHELL', type: 'PASSIVE' },
      ],
    },
  };
  const r1 = mk('R1', 'C25803', 'f-cc1');
  const r2 = mk('R2', 'C25804', 'f-cc2');
  if (!r1 || !r2) {
    console.log('  （本地库缺件，跳过）');
    return;
  }

  const hit = tryTopology([conn, r1, r2]);
  assert.ok(hit, '应命中 Type-C 模板');
  assert.equal(hit!.topology, 'usb-c-power');

  const byName = new Map(hit!.nets.map((n) => [n.name, n.pins]));
  const vbus = byName.get('VBUS_5V') ?? [];
  assert.ok(vbus.includes('J1.A4B9'), `VBUS 应含连接器 VBUS 脚：${vbus.join(',')}`);

  // **关键：CC1/CC2 必须各串一个电阻到 GND**
  const ccNets = hit!.nets.filter((n) => /^CC[12]_/.test(n.name));
  assert.equal(ccNets.length, 2, `应有 2 个 CC 网络，实际 ${ccNets.length}`);
  for (const n of ccNets) {
    assert.equal(n.pins.length, 2, `${n.name} 应是「CC 脚 + 电阻一脚」：${n.pins.join(',')}`);
  }
  // 两个电阻的另一端都要接到 GND
  const gnd = byName.get('GND') ?? [];
  assert.ok(gnd.some((p) => p.startsWith('R1.')), 'R1 一端应接 GND');
  assert.ok(gnd.some((p) => p.startsWith('R2.')), 'R2 一端应接 GND');
  // note 必须提醒 5.1kΩ（画错阻值就取不到电）
  assert.match(hit!.note, /5\.1k/, 'note 应提醒 CC 电阻必须是 5.1kΩ');
});

test('拓扑模板：Type-C 少了 CC 电阻时不命中（防止做出取不到电的板）', () => {
  const conn: TplPart = {
    refdes: 'J1',
    lcsc: 'C393939',
    category: 'usb',
    functionId: 'f-usb',
    part: {
      lcsc: 'C393939', text: '', symbolUuid: '', partId: '', footprintUuid: '', deviceUuid: '',
      title: 'TYPE-C16PIN', package: 'SMD',
      pins: [
        { number: 'A1B12', name: 'GND', type: 'PASSIVE' },
        { number: 'A4B9', name: 'VBUS', type: 'PASSIVE' },
        { number: 'A5', name: 'CC1', type: 'PASSIVE' },
        { number: 'B5', name: 'CC2', type: 'PASSIVE' },
      ],
    },
  };
  const r1 = mk('R1', 'C25803', 'f-x');
  if (!r1) return;
  // 只有一个电阻 → CC2 没下拉 → 不该命中（宁可交给 LLM 也别静默做出废板）
  const hit = tryTopology([conn, r1]);
  assert.notEqual(hit?.topology, 'usb-c-power', '缺 CC 电阻时不应命中 Type-C 模板');
});
