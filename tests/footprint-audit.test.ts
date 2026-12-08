import assert from 'node:assert/strict';
import test from 'node:test';
import { auditPads, type FootprintPad } from '../src/lceda/footprint-audit.ts';

/** 真实的 SOT-23-5 坐标（从 library/parts/C9900012741.part.eprj3 读出来的） */
const SOT23_POS: Array<[string, number, number]> = [
  ['1', 32.13, 35.93],
  ['2', 32.13, -1.46],
  ['3', 32.13, -38.86],
  ['4', -54.49, -38.87],
  ['5', -54.49, 35.93],
];

const sot23 = (h: number): FootprintPad[] =>
  SOT23_POS.map(([num, x, y]) => ({ num, x, y, w: 23.622, h }));

test('封装体检：焊盘高 39.37 > pitch 37.4 → 报重叠', () => {
  const r = auditPads(sot23(39.37));
  assert.equal(r.verdict, 'overlap');
  assert.ok(r.overlaps.length > 0, '应报出重叠');
  // 引脚间距应该是 37.4 左右
  assert.ok(r.pitch.y !== null && Math.abs(r.pitch.y - 37.4) < 0.1, `pitch.y=${r.pitch.y}`);
  assert.match(r.message, /物理重叠/);
  assert.match(r.message, /短路/);
});

test('封装体检：修成 34.4 后不再重叠', () => {
  const r = auditPads(sot23(34.3988));
  assert.equal(r.verdict, 'ok', `不该报重叠：${r.message}`);
  assert.equal(r.overlaps.length, 0);
  assert.match(r.message, /无重叠/);
});

test('封装体检：两侧焊盘（x 相差 86.6）不该被误判', () => {
  // 即使 y 完全相同，x 差 86.6 > 焊盘宽 23.6，就不是重叠
  const pads: FootprintPad[] = [
    { num: '1', x: 32.13, y: 0, w: 23.622, h: 34.4 },
    { num: '4', x: -54.49, y: 0, w: 23.622, h: 34.4 },
  ];
  const r = auditPads(pads);
  assert.equal(r.verdict, 'ok');
});

test('封装体检：左右排列时约束宽度', () => {
  const pads: FootprintPad[] = [
    { num: '1', x: 0, y: 0, w: 80, h: 30 },
    { num: '2', x: 50, y: 0, w: 80, h: 30 },
  ];
  const r = auditPads(pads);
  assert.equal(r.verdict, 'overlap');
  assert.equal(r.overlaps[0]!.axis, 'x');
  assert.ok(r.overlaps[0]!.depth > 0);
});

test('封装体检：报告重叠深度和需要的最小间距', () => {
  const pads: FootprintPad[] = [
    { num: '1', x: 0, y: 0, w: 20, h: 40 },
    { num: '2', x: 0, y: 35, w: 20, h: 40 },
  ];
  const r = auditPads(pads);
  assert.equal(r.overlaps.length, 1);
  const o = r.overlaps[0]!;
  // dy=35，需要 (40+40)/2=40 才不碰 → 压进 5mil
  assert.equal(o.dy, 35);
  assert.equal(o.need, 40);
  assert.ok(Math.abs(o.depth - 5) < 0.01, `depth=${o.depth}`);
});

test('封装体检：空/无尺寸不崩', () => {
  assert.equal(auditPads([]).verdict, 'ok');
  assert.match(auditPads([]).message, /无法体检/);
  assert.equal(auditPads([{ num: '1', x: 0, y: 0, w: 0, h: 0 }]).verdict, 'ok');
});

test('封装体检：单焊盘没有间距概念，不报重叠', () => {
  const r = auditPads([{ num: '1', x: 0, y: 0, w: 100, h: 100 }]);
  assert.equal(r.verdict, 'ok');
  assert.equal(r.pitch.x, null);
  assert.equal(r.pitch.y, null);
});