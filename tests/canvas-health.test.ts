import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCanvas, type CanvasCounts } from '../src/lceda/canvas-health.ts';

/**
 * 图面健康度推断。
 *
 * `eda_snapshot` 原来只返回三个裸数字（canvasPart / canvasNetFlags / canvasVisibleAttrs），
 * 模型得自己猜这些数字意味着什么。而实测最容易翻车的几种状态，
 * 光看数字就能发现，不需要额外调接口。
 */

const c = (over: Partial<CanvasCounts> = {}): CanvasCounts => ({
  part: 3,
  netFlags: 3,
  wires: 5,
  visibleAttrs: 9,
  flagNames: { GND: 1, VCC_3V3: 1 },
  ...over,
});

test('正常图面：verdict ok，无问题', () => {
  const h = auditCanvas(c());
  assert.equal(h.verdict, 'ok');
  assert.equal(h.issues.length, 0);
  assert.match(h.summary, /正常/);
});

test('空画布：明确报「一个器件都没有」', () => {
  const h = auditCanvas(c({ part: 0, wires: 0, netFlags: 0, visibleAttrs: 0, flagNames: {} }));
  assert.equal(h.verdict, 'suspicious');
  assert.ok(h.issues.some((i) => /一个器件都没有/.test(i)));
});

test('有器件但零走线：连线那步没成功', () => {
  const h = auditCanvas(c({ part: 3, wires: 0, netFlags: 0, flagNames: {} }));
  assert.equal(h.verdict, 'suspicious');
  const msg = h.issues.find((i) => /一条走线都没有/.test(i));
  assert.ok(msg, `应报「有件没线」，实际：${h.issues.join(' | ')}`);
  assert.match(String(msg), /不能交付|eda_wiring/);
});

test('有走线但零标签：网络名丢了', () => {
  const h = auditCanvas(c({ wires: 5, netFlags: 0, flagNames: {} }));
  assert.equal(h.verdict, 'suspicious');
  assert.ok(h.issues.some((i) => /没有任何网络标签/.test(i)));
});

test('可见属性爆炸：超过 max(24, part*6) 才提示', () => {
  // 2 个器件：阈值 max(24, 12)=24，20 个不报
  const ok = auditCanvas(c({ part: 2, visibleAttrs: 20, flagNames: { GND: 1 } }));
  assert.ok(!ok.issues.some((i) => /可见属性/.test(i)), '小板上 20 个属性属正常');

  // 2 个器件、40 个属性：远超阈值，要报
  const bad = auditCanvas(c({ part: 2, visibleAttrs: 40, flagNames: { GND: 1 } }));
  assert.equal(bad.verdict, 'suspicious');
  const msg = bad.issues.find((i) => /可见属性/.test(i));
  assert.ok(msg, `应报属性爆炸，实际：${bad.issues.join(' | ')}`);
  assert.match(String(msg), /平均每个器件 20\.0 个/);
});

test('属性数卡在阈值上不算问题', () => {
  // 3 个器件：阈值 max(24, 18)=24，正好 24 个不报
  const h = auditCanvas(c({ part: 3, visibleAttrs: 24 }));
  assert.ok(!h.issues.some((i) => /可见属性/.test(i)), '卡在边界上不该报');

  // 实测场景：3 器件连线后 17 个可见属性，绝对不该报
  const real = auditCanvas(c({ part: 3, visibleAttrs: 17 }));
  assert.equal(real.verdict, 'ok', `真实场景被误报了：${real.issues.join(' | ')}`);
});

test('重复标注：同网络多个符号要列出来', () => {
  const h = auditCanvas(c({ netFlags: 5, flagNames: { GND: 3, VCC_3V3: 2 } }));
  assert.equal(h.verdict, 'suspicious');
  const msg = h.issues.find((i) => /多个标签\/符号/.test(i));
  assert.ok(msg, `应报重复标注，实际：${h.issues.join(' | ')}`);
  assert.match(String(msg), /GND×3/);
  assert.match(String(msg), /VCC_3V3×2/);
});

test('单次标注不报（flagNames 全为 1）', () => {
  const h = auditCanvas(c({ netFlags: 2, flagNames: { GND: 1, VCC: 1 } }));
  assert.ok(!h.issues.some((i) => /多个标签\/符号/.test(i)));
});

test('多个问题同时存在时都要报出来', () => {
  // 有器件没走线 + 属性爆炸（40 个远超阈值）
  const h = auditCanvas(
    c({ part: 2, wires: 0, netFlags: 0, visibleAttrs: 40, flagNames: {} }),
  );
  assert.ok(h.issues.length >= 2, `应报多条，实际 ${h.issues.length}：${h.issues.join(' | ')}`);
  assert.match(h.summary, /2 处|多处|可疑/);
});

test('summary 里带具体数字，便于一眼判断', () => {
  const h = auditCanvas(c());
  assert.match(h.summary, /3 器件/);
  assert.match(h.summary, /5 走线/);
  assert.match(h.summary, /3 标签/);
});

test('只有器件、没连线、没属性：不该报属性爆炸（0 个属性怎么会爆）', () => {
  const h = auditCanvas(c({ part: 3, wires: 0, netFlags: 0, visibleAttrs: 0, flagNames: {} }));
  assert.ok(!h.issues.some((i) => /可见属性/.test(i)));
});