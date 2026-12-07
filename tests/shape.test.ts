import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSymbolShape,
  parseFootprintShape,
  parsePathPoints,
  PIN_ELECTRIC_TYPES,
} from '../src/lib/shape/parser.ts';

// 真实样本（来自嘉立创官方库公开接口，已脱敏为行级片段）
const PIN_SAMPLE =
  'P~show~0~1~315~185~180~gge41~0^^315~185^^M315,185h10~#880000^^1~328.7~189~0~VBAT~start~~~#0000FF^^1~324.5~184~0~1~end~~~#0000FF^^0~322~185^^0~M 325 188 L 328 185 L 325 182';
const RECT_SAMPLE = 'R~325~175~2~2~150~250~#880000~1~0~none~gge1~0~';
const ELLIPSE_SAMPLE = 'E~330~180~1.5~1.5~#880000~1~0~#880000~gge2~0';
const PAD_SAMPLE = 'PAD~OVAL~580.173~-210.318~1.063~5.9055~1~~1~0~580.173 -212.7392 580.173 -207.8968~0~rep4~0~~Y~0~0~0.1969~580.1728,-210.3183';
const TRACK_SAMPLE = 'TRACK~0.7874~3~~579.6 -240.2 604 -240.2 604 -214 577.9 -214 577.9 -240.2 580.9 -240.2~gge56~0';
const SOLIDREGION_SAMPLE = 'SOLIDREGION~100~~M 601.3742 -212.05 L 601.3742 -213.3098 L 602.2798 -213.3098 L 602.2798 -212.05 Z~cutout~gge107~~~~0';
const CIRCLE_SAMPLE = 'CIRCLE~573.2835~-209.3335~0.1181~0.2362~101~gge293~0~~';

test('引脚解析：连接点、编号、名称、电气类型、长度', () => {
  const { items, warnings } = parseSymbolShape([PIN_SAMPLE]);
  assert.equal(warnings.length, 0);
  assert.equal(items.length, 1);
  const pin = items[0]!;
  assert.equal(pin.kind, 'pin');
  if (pin.kind !== 'pin') return;

  assert.equal(pin.number, '1');
  assert.equal(pin.x, 315);
  assert.equal(pin.y, 185);
  assert.equal(pin.rotation, 180);
  assert.equal(pin.name, 'VBAT');
  assert.equal(pin.length, 10, '应从路径 M315,185h10 推出长度 10');
  assert.equal(pin.electricType, 'UNDEFINED');
  assert.deepEqual(pin.namePos, { x: 328.7, y: 189 });
  assert.deepEqual(pin.numberPos, { x: 324.5, y: 184 });
});

test('引脚电气类型按编码映射', () => {
  assert.equal(PIN_ELECTRIC_TYPES[0], 'UNDEFINED');
  assert.equal(PIN_ELECTRIC_TYPES[4], 'POWER');
  assert.equal(PIN_ELECTRIC_TYPES[5], 'GROUND');
  assert.equal(PIN_ELECTRIC_TYPES[8], 'PASSIVE');
});

test('矩形与椭圆解析', () => {
  const { items } = parseSymbolShape([RECT_SAMPLE, ELLIPSE_SAMPLE]);
  const rect = items.find((i) => i.kind === 'rect');
  const ell = items.find((i) => i.kind === 'ellipse');
  assert.ok(rect && rect.kind === 'rect');
  if (rect.kind === 'rect') {
    assert.equal(rect.width, 150);
    assert.equal(rect.height, 250);
    assert.equal(rect.fillColor, null, 'fillColor=none 应转成 null');
  }
  assert.ok(ell && ell.kind === 'ellipse');
  if (ell.kind === 'ellipse') {
    assert.equal(ell.rx, 1.5);
    assert.equal(ell.fillColor, '#880000');
  }
});

test('焊盘解析：形状、中心、尺寸、层、编号', () => {
  const { items } = parseFootprintShape([PAD_SAMPLE]);
  const pad = items[0]!;
  assert.equal(pad.kind, 'pad');
  if (pad.kind !== 'pad') return;
  assert.equal(pad.shape, 'OVAL');
  assert.equal(pad.cx, 580.173);
  assert.equal(pad.cy, -210.318);
  assert.equal(pad.width, 1.063);
  assert.equal(pad.height, 5.9055);
  assert.equal(pad.layer, 1);
  assert.equal(pad.number, '1');
});

test('走线解析：宽度、层、点列', () => {
  const { items } = parseFootprintShape([TRACK_SAMPLE]);
  const t = items[0]!;
  assert.equal(t.kind, 'track');
  if (t.kind !== 'track') return;
  assert.equal(t.width, 0.7874);
  assert.equal(t.layer, 3);
  assert.equal(t.points.length, 6);
  assert.deepEqual(t.points[0], { x: 579.6, y: -240.2 });
});

test('实心区域解析：路径转点列，保留 regionType', () => {
  const { items } = parseFootprintShape([SOLIDREGION_SAMPLE]);
  const p = items[0]!;
  assert.equal(p.kind, 'poly');
  if (p.kind !== 'poly') return;
  assert.equal(p.points.length, 4);
  assert.equal(p.layer, 100);
  assert.equal(p.regionType, 'cutout');
});

test('圆解析', () => {
  const { items } = parseFootprintShape([CIRCLE_SAMPLE]);
  const c = items[0]!;
  assert.equal(c.kind, 'circle');
  if (c.kind !== 'circle') return;
  assert.equal(c.r, 0.1181);
  assert.equal(c.layer, 101);
});

test('未知类型不被静默丢弃：产生 warning', () => {
  const { items, warnings } = parseSymbolShape(['X~unknown~line']);
  assert.equal(items.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!.reason, /未处理的符号图元类型/);
});

test('ARC 与 SVGNODE 跳过但有说明', () => {
  const fp = parseFootprintShape(['ARC~1.5748~3~~M 1 2 A 3 4 0 1 0 5 6~~rep3~0', 'SVGNODE~{"gId":"g1"}']);
  assert.equal(fp.items.length, 0);
  assert.equal(fp.warnings.length, 2);
  assert.ok(fp.warnings.some((w) => w.reason.includes('ARC')));
  assert.ok(fp.warnings.some((w) => w.reason.includes('SVGNODE')));
});

test('空行被忽略', () => {
  const { items, warnings } = parseSymbolShape(['', '   ']);
  assert.equal(items.length, 0);
  assert.equal(warnings.length, 0);
});

test('路径点解析支持负数与小数', () => {
  const pts = parsePathPoints('M 601.3742 -212.05 L 602.2798 -213.3098 Z');
  assert.deepEqual(pts, [
    { x: 601.3742, y: -212.05 },
    { x: 602.2798, y: -213.3098 },
  ]);
});
