import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePadSize } from '../src/lib/shape/footprint.ts';

test('焊盘归一化：SOT-23-5 的宽高错位能被压住', () => {
  // 实测数据：pitch 0.95mm = 37.4mil，焊盘 width 23.6 / height 39.4
  // 高度 39.4 > pitch 37.4 → 沿 Y 重叠 2mil
  const pads = [0, 1, 2, 3, 4].map((i) => ({
    num: String(i + 1),
    x: 0,
    y: -i * 37.4,
    w: 23.622,
    h: 39.37,
  }));
  const r = normalizePadSize(pads);
  assert.ok(r.adjustments.length > 0, '应该报出调整');
  for (const p of r.pads) {
    assert.ok(p.h <= 37.4 * 0.92 + 0.01, `高度 ${p.h} 应压到间距 92% 以内`);
    assert.equal(p.w, 23.622, '宽度没超限，不该动');
  }
  // 调整记录要说清是哪根轴、从多少到多少、间距多少
  const adj = r.adjustments[0]!;
  assert.equal(adj.axis, 'h');
  assert.ok(adj.from > adj.to);
  assert.ok(Math.abs(adj.pitch - 37.4) < 0.01);
});

test('焊盘归一化：尺寸本来就合理时不动', () => {
  const pads = [0, 1, 2].map((i) => ({
    num: String(i + 1),
    x: 0,
    y: -i * 37.4,
    w: 39.4, // 长边沿 X（垂直于引脚排列）——这才是对的方向
    h: 23.6, // 短边沿 Y，小于 pitch
  }));
  const r = normalizePadSize(pads);
  assert.equal(r.adjustments.length, 0, '不该有调整');
  assert.deepEqual(
    r.pads.map((p) => [p.w, p.h]),
    pads.map((p) => [p.w, p.h]),
  );
});

test('焊盘归一化：左右排列时约束宽度', () => {
  const pads = [0, 1].map((i) => ({
    num: String(i + 1),
    x: i * 50,
    y: 0,
    w: 80, // 宽 80 > 间距 50
    h: 30,
  }));
  const r = normalizePadSize(pads);
  const adj = r.adjustments.find((a) => a.axis === 'w');
  assert.ok(adj, '应报宽度超限');
  assert.ok(adj!.to <= 50 * 0.92 + 0.01);
});

test('焊盘归一化：单个焊盘 / 空数组不崩', () => {
  assert.deepEqual(normalizePadSize([]).adjustments, []);
  const one = normalizePadSize([{ num: '1', x: 0, y: 0, w: 100, h: 100 }]);
  assert.deepEqual(one.adjustments, [], '只有一个焊盘时没有「间距」概念，不该动');
  assert.equal(one.pads[0]!.w, 100);
});

test('焊盘归一化：斜向排列（两轴都有偏移）不该误判为相邻', () => {
  // 两个焊盘在对角线方向，dx 和 dy 都很大 —— 不是相邻引脚
  const pads = [
    { num: '1', x: 0, y: 0, w: 100, h: 100 },
    { num: '2', x: 200, y: 200, w: 100, h: 100 },
  ];
  const r = normalizePadSize(pads);
  assert.deepEqual(r.adjustments, [], '斜向排列不算相邻，不该压尺寸');
});