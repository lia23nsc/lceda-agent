import assert from 'node:assert/strict';
import test from 'node:test';
import { tryTopology, type TplPart } from '../src/agents/topologies.ts';

/**
 * 按键去抖模板。
 *
 * 这是最基础的输入电路，接法完全固定，但 LLM 常犯两个错：
 *  ① 把上拉接到信号侧和按键并联（等于没上拉）
 *  ② 忘了按键另一端要接地，画成「按键串在信号线中间」
 */

function mk(
  refdes: string,
  category: string | undefined,
  pins: string[],
  functionId = '',
): TplPart {
  return {
    refdes,
    lcsc: 'C000',
    ...(category ? { category } : {}),
    functionId,
    part: {
      pins: pins.map((p) => ({ name: p, number: p })),
    },
  } as unknown as TplPart;
}

test('按键去抖：1 电阻 + 1 按键 + 1 电容 → 正确拓扑', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2'], '上拉电阻'),
    mk('SW1', 'switch', ['1', '2'], '按键'),
    mk('C1', 'capacitor', ['1', '2'], '去抖电容'),
  ];
  const hit = tryTopology(parts);
  assert.ok(hit, '应命中模板');
  assert.equal(hit!.topology, 'button-debounce');

  const net = (name: string): string[] =>
    hit!.nets.find((n) => n.name === name)?.pins ?? [];

  // 上拉电阻：一脚 VCC、一脚信号
  assert.deepEqual(net('VCC'), ['R1.1']);
  // 信号节点：电阻另一端 + 按键一端 + 电容一端
  assert.deepEqual(net('BTN').sort(), ['C1.1', 'R1.2', 'SW1.1']);
  // 地：按键另一端 + 电容另一端
  assert.deepEqual(net('GND').sort(), ['C1.2', 'SW1.2']);
});

test('按键去抖：没有去抖电容也能命中（2 元件版）', () => {
  const parts = [mk('R1', 'resistor', ['1', '2']), mk('SW1', 'switch', ['1', '2'])];
  const hit = tryTopology(parts);
  assert.ok(hit);
  assert.equal(hit!.topology, 'button-debounce');
  const btn = hit!.nets.find((n) => n.name === 'BTN')?.pins ?? [];
  assert.equal(btn.length, 2, '无电容时信号节点只有 2 个脚');
});

test('按键去抖：关键的「按键另一端必须接地」', () => {
  const parts = [mk('R1', 'resistor', ['1', '2']), mk('SW1', 'switch', ['1', '2'])];
  const hit = tryTopology(parts);
  const gnd = hit!.nets.find((n) => n.name === 'GND')?.pins ?? [];
  assert.ok(gnd.includes('SW1.2'), '按键另一端一定要进 GND，否则按下时没有回路');
  // 不能出现「按键串在信号线中间」（两端都在信号网络）
  const btn = hit!.nets.find((n) => n.name === 'BTN')?.pins ?? [];
  assert.ok(!btn.includes('SW1.2'), '按键另一端不能也在信号节点');
});

test('按键去抖：2 个电阻 → 不命中（可能是分压，交给 LLM）', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2']),
    mk('R2', 'resistor', ['1', '2']),
    mk('SW1', 'switch', ['1', '2']),
  ];
  const hit = tryTopology(parts);
  assert.ok(!hit || hit.topology !== 'button-debounce', '多电阻时不该强行套模板');
});

test('按键去抖：2 个按键 → 不命中', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2']),
    mk('SW1', 'switch', ['1', '2']),
    mk('SW2', 'switch', ['1', '2']),
  ];
  const hit = tryTopology(parts);
  assert.ok(!hit || hit.topology !== 'button-debounce');
});

test('按键去抖：只有电阻没有按键 → 不命中', () => {
  const parts = [mk('R1', 'resistor', ['1', '2']), mk('C1', 'capacitor', ['1', '2'])];
  const hit = tryTopology(parts);
  assert.ok(!hit || hit.topology !== 'button-debounce');
});

test('按键去抖：靠位号 S1 也能识别按键（category 缺失时）', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2']),
    mk('S1', undefined, ['1', '2']), // 没有 category
  ];
  const hit = tryTopology(parts);
  assert.ok(hit, 'S1 这种位号应该能认出是按键');
  assert.equal(hit!.topology, 'button-debounce');
});
// ---------------------------------------------------------------------------
// 互不干扰：加了新模板后，原有场景不能被抢走
// ---------------------------------------------------------------------------

test('互不干扰：2 个电阻仍然是分压，不会被按键模板抢走', () => {
  const parts = [mk('R1', 'resistor', ['1', '2']), mk('R2', 'resistor', ['1', '2'])];
  const hit = tryTopology(parts);
  assert.ok(hit, '两个电阻应该命中分压');
  assert.equal(hit!.topology, 'divider');
});

test('互不干扰：1 电容 + 1 电阻不会被认成按键电路', () => {
  const parts = [mk('R1', 'resistor', ['1', '2']), mk('C1', 'capacitor', ['1', '2'])];
  const hit = tryTopology(parts);
  // 命中什么都行，但绝不能是 button-debounce（没有按键）
  assert.ok(!hit || hit.topology !== 'button-debounce');
});

test('互不干扰：按键场景不会被分压/其他模板抢走', () => {
  const variants = [
    [mk('R1', 'resistor', ['1', '2']), mk('SW1', 'switch', ['1', '2'])],
    [
      mk('R1', 'resistor', ['1', '2']),
      mk('SW1', 'switch', ['1', '2']),
      mk('C1', 'capacitor', ['1', '2']),
    ],
  ];
  for (const parts of variants) {
    const hit = tryTopology(parts);
    assert.equal(hit?.topology, 'button-debounce', '按键场景必须命中按键模板');
  }
});

// ---------------------------------------------------------------------------
// 4 脚轻触开关（TS-1187 这类）——实测用户真实器件就是 4 脚
// ---------------------------------------------------------------------------

test('按键去抖：4 脚轻触开关（A/C/2/4）也能命中', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2'], '上拉'),
    mk('T1', 'switch', ['A', 'C', '2', '4'], '轻触按键'),
    mk('C1', 'capacitor', ['1', '2'], '去抖'),
  ];
  const hit = tryTopology(parts);
  assert.ok(hit, '4 脚按键不该被拒（这是最主流的封装）');
  assert.equal(hit!.topology, 'button-debounce');
});

test('按键去抖：4 脚按键的同一侧脚要成对接上，不能标成 NC', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2'], '上拉'),
    mk('T1', 'switch', ['A', 'C', '2', '4'], '轻触按键'),
  ];
  const hit = tryTopology(parts);
  const net = (name: string): string[] => hit!.nets.find((n) => n.name === name)?.pins ?? [];

  // A 与 2 同侧（内部短接）→ 都进信号网络
  const btn = net('BTN');
  assert.ok(btn.includes('T1.A') && btn.includes('T1.2'), `信号侧应含 A 和 2，实际 ${btn.join(',')}`);
  // C 与 4 同侧 → 都进地
  const gnd = net('GND');
  assert.ok(gnd.includes('T1.C') && gnd.includes('T1.4'), `地侧应含 C 和 4，实际 ${gnd.join(',')}`);

  // 关键：不能有 NC_T1_* 这种误标（它们不是真的未连接）
  const nc = hit!.nets.filter((n) => n.name.startsWith('NC_T1_'));
  assert.equal(nc.length, 0, `不该把内部短接的脚标成 NC，实际标了：${nc.map((n) => n.name).join(',')}`);
});

test('按键去抖：4 脚按键的信号侧和地侧不能重叠', () => {
  const parts = [
    mk('R1', 'resistor', ['1', '2']),
    mk('T1', 'switch', ['A', 'C', '2', '4']),
  ];
  const hit = tryTopology(parts);
  const btn = new Set(hit!.nets.find((n) => n.name === 'BTN')?.pins ?? []);
  const gnd = new Set(hit!.nets.find((n) => n.name === 'GND')?.pins ?? []);
  for (const pin of btn) {
    assert.ok(!gnd.has(pin) || !pin.startsWith('T1.'), `按键脚 ${pin} 不能同时出现在信号侧和地侧`);
  }
});
