import assert from 'node:assert/strict';
import test from 'node:test';
import { clusterLayout, sharedNetWeights, weightOf, type LayoutNode } from '../src/kernel/layout/cluster.ts';

const owner = (pin: string): string => pin.split('.')[0] ?? '';

/** 真实的两级电路：Type-C + LDO + 2 电容 + 2 电阻 */
const NODES: LayoutNode[] = [
  { id: 'J1', w: 400, h: 300 },
  { id: 'U1', w: 120, h: 100 },
  { id: 'C1', w: 60, h: 40 },
  { id: 'C2', w: 60, h: 40 },
  { id: 'R1', w: 50, h: 30 },
  { id: 'R2', w: 50, h: 30 },
];

const NETS = [
  { name: 'VBUS', pins: ['J1.A4', 'U1.1', 'C1.1', 'R1.1', 'R2.1'] },
  { name: 'GND', pins: ['J1.A1', 'U1.2', 'C1.2', 'C2.2', 'R1.2', 'R2.2'] },
  { name: 'CC1', pins: ['J1.A5', 'R1.1'] },
  { name: 'CC2', pins: ['J1.B5', 'R2.1'] },
  { name: 'VOUT', pins: ['U1.5', 'C2.1'] },
];

function overlaps(nodes: LayoutNode[], pos: Map<string, { x: number; y: number }>): number {
  const list = [...pos.entries()];
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = nodes.find((x) => x.id === list[i]![0])!;
      const b = nodes.find((x) => x.id === list[j]![0])!;
      const dx = Math.abs(list[i]![1].x - list[j]![1].x);
      const dy = Math.abs(list[i]![1].y - list[j]![1].y);
      if (dx < (a.w + b.w) / 2 && dy < (a.h + b.h) / 2) n++;
    }
  }
  return n;
}

test('共享网络权重：同一网络的器件两两成对', () => {
  const w = sharedNetWeights(NETS, owner);
  // J1 和 R1 共享 VBUS + GND + CC1 = 3 个
  assert.equal(weightOf(w, 'J1', 'R1'), 3);
  // C2 和 R1 只共享 GND = 1 个
  assert.equal(weightOf(w, 'C2', 'R1'), 1);
  // 权重与顺序无关
  assert.equal(weightOf(w, 'R1', 'J1'), 3);
});

test('共享网络权重：单引脚网络不产生连接', () => {
  const w = sharedNetWeights([{ name: 'NC', pins: ['U1.3'] }], owner);
  assert.equal(w.size, 0, '只有一个器件参与的网络不该建立连接');
});

test('连接感知布局：排完不能有重叠', () => {
  const w = sharedNetWeights(NETS, owner);
  const r = clusterLayout(NODES, w, 60);
  assert.equal(overlaps(NODES, r.pos), 0, '器件不能物理重叠');
});

test('连接感知布局：间隙不小于 gap', () => {
  const w = sharedNetWeights(NETS, owner);
  const gap = 60;
  const r = clusterLayout(NODES, w, gap);
  const list = [...r.pos.entries()];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = NODES.find((x) => x.id === list[i]![0])!;
      const b = NODES.find((x) => x.id === list[j]![0])!;
      const dx = Math.abs(list[i]![1].x - list[j]![1].x);
      const dy = Math.abs(list[i]![1].y - list[j]![1].y);
      // 两轴至少有一个满足分离距离
      const okX = dx >= (a.w + b.w) / 2 + gap - 1;
      const okY = dy >= (a.h + b.h) / 2 + gap - 1;
      assert.ok(okX || okY, `${list[i]![0]} 与 ${list[j]![0]} 间隙不足：dx=${dx.toFixed(1)} dy=${dy.toFixed(1)}`);
    }
  }
});

test('连接感知布局：强连接的器件被拉到「刚好不重叠」的距离', () => {
  const w = sharedNetWeights(NETS, owner);
  const r = clusterLayout(NODES, w, 60);
  const d = (a: string, b: string): number => {
    const pa = r.pos.get(a)!;
    const pb = r.pos.get(b)!;
    return Math.hypot(pa.x - pb.x, pa.y - pb.y);
  };
  const size = (id: string): LayoutNode => NODES.find((x) => x.id === id)!;

  // 注意不能直接比「J1-R1 < J1-C2」——J1 是 400x300 的大件，
  // 物理上 R1 至少要被推到 (400+50)/2=225 中心距之外，这个硬约束会盖过连接强度。
  // 真正能验的是：**共享网络最多的那对，中心距接近其最小可能值**（说明被拉得最紧）。
  const j1 = size('J1');
  const r1 = size('R1');
  const minPossible = Math.max((j1.w + r1.w) / 2, (j1.h + r1.h) / 2); // 至少一轴要分开
  const actual = d('J1', 'R1');
  assert.ok(
    actual < minPossible * 2.2,
    `J1-R1 共享 3 个网络，应该被拉得较紧：实际 ${actual.toFixed(0)}，最小可能 ${minPossible.toFixed(0)}`,
  );
});

test('连接感知布局：坐标非负、结果是确定的', () => {
  const w = sharedNetWeights(NETS, owner);
  const r1 = clusterLayout(NODES, w, 60);
  for (const [, p] of r1.pos) {
    assert.ok(p.x >= 0 && p.y >= 0, '归一化后坐标应非负');
  }
  // 同样输入两次结果一致（无随机性）
  const r2 = clusterLayout(NODES, w, 60);
  for (const [id, p] of r1.pos) {
    const q = r2.pos.get(id)!;
    assert.equal(q.x, p.x);
    assert.equal(q.y, p.y);
  }
});

test('连接感知布局：单器件 / 空输入不崩', () => {
  assert.deepEqual(clusterLayout([], new Map(), 60).pos.size, 0);
  const one = clusterLayout([{ id: 'U1', w: 100, h: 50 }], new Map(), 60);
  assert.deepEqual(one.pos.get('U1'), { x: 0, y: 0 });
  assert.equal(one.bbox.w, 100);
});

test('连接感知布局：完全无连接的器件也会被分开（不叠一起）', () => {
  const nodes: LayoutNode[] = [
    { id: 'A', w: 100, h: 100 },
    { id: 'B', w: 100, h: 100 },
    { id: 'C', w: 100, h: 100 },
  ];
  const r = clusterLayout(nodes, new Map(), 60);
  assert.equal(overlaps(nodes, r.pos), 0);
});