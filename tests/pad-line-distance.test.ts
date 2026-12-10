import assert from 'node:assert/strict';
import test from 'node:test';
import { padLineDistance, type GeomPad, type GeomLine } from '../src/kernel/checker/geometry.ts';

/**
 * 走线到焊盘的间距。
 *
 * **背景**：这里原来用「焊盘中心到线段距离 − 外接圆半径 − 线半宽」。
 * 对细长焊盘（Type-C 的焊盘约 12×79mil）外接圆半径有 40mil，
 * 而实际半宽只有 6mil —— 于是中心 40mil 内的任何走线都被算成「间距 0」。
 *
 * 实测后果：一块用官方引擎 6mil 规则布好的板被报 7 处 DRC_PAD_TRACE「间距 0.000mm」，
 * 逐个核对发现：
 *   · 有的是同网络走线接到自己焊盘上（正常连接，本来就该豁免）
 *   · 有的线压根不在焊盘附近
 * 修成矩形精确算法后，同一块板 PAD_TRACE 7 → 0。
 */

const pad = (over: Partial<GeomPad> = {}): GeomPad => ({
  num: 'U1.1',
  netName: 'VIN',
  layerId: 1,
  x: 0,
  y: 0,
  w: 12, // 细长焊盘：宽 12、高 79
  h: 79,
  shape: 'RECT',
  ...over,
});

const line = (over: Partial<GeomLine> = {}): GeomLine => ({
  layerId: 1,
  netName: 'OTHER',
  width: 6,
  x1: 0,
  y1: 0,
  x2: 0,
  y2: 0,
  ...over,
});

test('远离焊盘的走线：距离正确（不再被外接圆吃掉）', () => {
  // 焊盘中心 (0,0)，宽 12 高 79 → 实际右边界在 x=6
  // 走线在 x=30 处竖着走（y 从 -100 到 100），边到边 = 30 - 6 - 3 = 21
  const p = pad();
  const l = line({ x1: 30, y1: -100, x2: 30, y2: 100 });
  const d = padLineDistance(p, l);
  assert.ok(Math.abs(d - 21) < 0.5, `应为 21mil，实际 ${d}`);

  // **旧算法会给出 0**：中心距 30 < 外接圆半径 40 → 30 - 40 - 3 < 0 → 取 0
  const circumRadius = Math.sqrt((12 / 2) ** 2 + (79 / 2) ** 2);
  assert.ok(circumRadius > 39, `外接圆半径 ${circumRadius} 确实远大于半宽 6`);
});

test('穿过焊盘本体的走线：距离 0', () => {
  const d = padLineDistance(pad(), line({ x1: -50, y1: 0, x2: 50, y2: 0 }));
  assert.equal(d, 0);
});

test('端点落在焊盘内的走线：距离 0', () => {
  const d = padLineDistance(pad(), line({ x1: 0, y1: 0, x2: 200, y2: 0 }));
  assert.equal(d, 0);
});

test('沿焊盘长边外侧平行走线：按短边半宽算，不受长边影响', () => {
  // 焊盘高 79（y 从 -39.5 到 39.5），走线在 y=60 横着过
  // 边到边 = 60 - 39.5 - 3 = 17.5
  const d = padLineDistance(pad(), line({ x1: -100, y1: 60, x2: 100, y2: 60 }));
  assert.ok(Math.abs(d - 17.5) < 0.5, `应为 17.5mil，实际 ${d}`);
});

test('椭圆焊盘仍用圆近似（保持原行为）', () => {
  const p = pad({ shape: 'ELLIPSE', w: 20, h: 20 });
  const l = line({ x1: 30, y1: -50, x2: 30, y2: 50 });
  const d = padLineDistance(p, l);
  // 中心距 30 - 半径 14.14 - 半线宽 3 ≈ 12.86
  assert.ok(d > 12 && d < 14, `椭圆焊盘应约 12.9mil，实际 ${d}`);
});

test('同一条线对细长焊盘的两个方向都合理（横放 vs 竖放）', () => {
  // 竖放：宽 12 高 79
  const tall = padLineDistance(pad(), line({ x1: 40, y1: -200, x2: 40, y2: 200 }));
  // 横放：宽 79 高 12（同一块焊盘转 90°）
  const wide = padLineDistance(pad({ w: 79, h: 12 }), line({ x1: 0, y1: 40, x2: 0, y2: 40 }));
  // 竖放边到边 = 40 - 6 - 3 = 31；横放同样应是 40 - 6 - 3 = 31
  assert.ok(Math.abs(tall - 31) < 0.5, `竖放应 31mil，实际 ${tall}`);
  assert.ok(Math.abs(wide - 31) < 0.5, `横放应 31mil，实际 ${wide}`);
});

test('不同线宽按各自半宽扣减', () => {
  const thin = padLineDistance(pad(), line({ x1: 30, y1: -100, x2: 30, y2: 100, width: 6 }));
  const thick = padLineDistance(pad(), line({ x1: 30, y1: -100, x2: 30, y2: 100, width: 20 }));
  // 线更粗 → 边到边更近，差 (20-6)/2 = 7
  assert.ok(Math.abs((thin - thick) - 7) < 0.5, `粗细差应 7mil，实际 ${thin - thick}`);
});