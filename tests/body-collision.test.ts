import assert from 'node:assert/strict';
import test from 'node:test';
import { outward } from '../src/lceda/schematic-layout.ts';
import {
  crossesBody,
  endsInsideBody,
  auditBodies,
  boxFromPins,
  type Box,
  type Seg,
} from '../src/lceda/body-collision.ts';

/**
 * 走线穿过器件本体的检测。
 *
 * 关键区分：
 *  · **穿过**（两端都在外、线段与本体重叠）—— 是错图，线看起来从 IC 中间穿过去
 *  · **扎入**（端点落进本体）—— 也是问题，但成因不同（端点算错）
 *  · **边界接触**（端点就在本体边上）—— **正常**，因为引脚就在边界上
 *
 * 第三种最容易误判：实测 `[[100,150],[50,150]]`（起点在左边框往外拉）
 * 用原矩形判定会被算成「横穿」。
 */

const BOX: Box = { minX: 100, maxX: 200, minY: 100, maxY: 200 };

test('横穿：两端在外、从中间穿过去 → true', () => {
  assert.equal(crossesBody([[50, 150], [250, 150]], BOX), true);
  assert.equal(crossesBody([[150, 50], [150, 250]], BOX), true);
});

test('绕开：完全在上面/下面经过 → false', () => {
  assert.equal(crossesBody([[50, 250], [250, 250]], BOX), false);
  assert.equal(crossesBody([[50, 50], [250, 50]], BOX), false);
});

test('边界接触：从边框往外拉（正常引脚连线）→ false', () => {
  assert.equal(crossesBody([[100, 150], [50, 150]], BOX), false, '左边框往外');
  assert.equal(crossesBody([[200, 150], [250, 150]], BOX), false, '右边框往外');
  assert.equal(crossesBody([[150, 100], [150, 50]], BOX), false, '上边框往外');
});

test('边界接触：沿边框走 → false', () => {
  assert.equal(crossesBody([[100, 150], [100, 280]], BOX), false);
});

test('端点落进本体 → endsInsideBody 为 true，crossesBody 为 false（分开报告）', () => {
  const seg: Seg = [[150, 150], [150, 300]];
  assert.equal(endsInsideBody(seg, BOX), true);
  assert.equal(crossesBody(seg, BOX), false, '扎入和穿过要分开，不能混为一谈');
});

test('两端都在内部 → endsInsideBody 为 true', () => {
  assert.equal(endsInsideBody([[120, 120], [180, 180]], BOX), true);
});

test('完全在远处 → 都不是', () => {
  const seg: Seg = [[500, 500], [600, 600]];
  assert.equal(crossesBody(seg, BOX), false);
  assert.equal(endsInsideBody(seg, BOX), false);
});

test('退化矩形（宽或高为 0）不该崩，也不该报穿越', () => {
  const flat: Box = { minX: 100, maxX: 100, minY: 100, maxY: 200 };
  assert.doesNotThrow(() => crossesBody([[50, 150], [250, 150]], flat));
});

// ---------------------------------------------------------------------------
// auditBodies：一次检查多个网络 × 多个器件
// ---------------------------------------------------------------------------

test('auditBodies：报出是哪条线、哪个网络的、穿过了谁', () => {
  const layouts = [
    {
      net: 'VCC',
      trunk: [[50, 150], [250, 150]] as Seg, // 横穿 U1
      drops: [] as Seg[],
      stub: null,
    },
  ];
  const v = auditBodies(layouts, [{ ...BOX, designator: 'U1' }]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.net, 'VCC');
  assert.equal(v[0]!.kind, 'trunk');
  assert.equal(v[0]!.designator, 'U1');
  assert.equal(v[0]!.type, 'crosses');
  assert.match(v[0]!.message, /横穿\**\s*U1 本体/, '消息里要指明是谁被穿过');
});

test('auditBodies：下垂线也要查，不能只看主干', () => {
  const layouts = [
    {
      net: 'GND',
      trunk: null,
      drops: [[[150, 50], [150, 250]] as Seg], // 竖直穿过
      stub: null,
    },
  ];
  const v = auditBodies(layouts, [{ ...BOX, designator: 'U2' }]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.kind, 'drop');
  assert.match(v[0]!.message, /下垂线/);
});

test('auditBodies：正常的边界接线不该报', () => {
  const layouts = [
    {
      net: 'SIG',
      trunk: [[100, 150], [100, 300]] as Seg, // 沿左边框往下（正常）
      drops: [[[100, 150], [50, 150]] as Seg], // 从边框往外拉（正常）
      stub: null,
    },
  ];
  const v = auditBodies(layouts, [{ ...BOX, designator: 'U3' }]);
  assert.equal(v.length, 0, `正常接线被误报了：${v.map((x) => x.message).join('; ')}`);
});

test('auditBodies：多个网络多个器件，只报真正冲突的', () => {
  const layouts = [
    { net: 'A', trunk: [[50, 150], [250, 150]] as Seg, drops: [], stub: null }, // 穿 U1
    { net: 'B', trunk: [[50, 400], [250, 400]] as Seg, drops: [], stub: null }, // 不碰
  ];
  const v = auditBodies(layouts, [{ ...BOX, designator: 'U1' }]);
  assert.equal(v.length, 1);
  assert.equal(v[0]!.net, 'A');
});

// ---------------------------------------------------------------------------
// boxFromPins
// ---------------------------------------------------------------------------

test('boxFromPins：从引脚推出包围盒', () => {
  const b = boxFromPins('U1', [
    { x: 100, y: 100 },
    { x: 200, y: 100 },
    { x: 100, y: 200 },
    { x: 200, y: 200 },
  ]);
  assert.ok(b);
  assert.equal(b!.minX, 100);
  assert.equal(b!.maxX, 200);
  assert.equal(b!.minY, 100);
  assert.equal(b!.maxY, 200);
});

test('boxFromPins：单引脚时给厚度（否则退化成零面积）', () => {
  const b = boxFromPins('U1', [{ x: 100, y: 100 }]);
  assert.ok(b);
  assert.ok(b!.maxX > b!.minX, '单引脚也要有宽度');
  assert.ok(b!.maxY > b!.minY, '单引脚也要有高度');
});

test('boxFromPins：引脚共线时给厚度', () => {
  const b = boxFromPins('U1', [
    { x: 100, y: 100 },
    { x: 100, y: 200 },
  ]);
  assert.ok(b);
  assert.ok(b!.maxX > b!.minX, '竖直排列的引脚，宽度要补出来');
});

test('boxFromPins：空引脚返回 null', () => {
  assert.equal(boxFromPins('U1', []), null);
});

for (const side of ['left', 'right', 'top', 'bottom']) {
  const [dx, dy] = outward(side, 20);
  const pins = [-1, 0, 1].map(i => ({ x: 100 + i * dy, y: 100 + i * dx, side }));
  const box = boxFromPins('J1', pins)!;
  test(`boxFromPins：${side} 同侧排针中间脚可直出`, () => {
    const stub: Seg = [[100, 100], [100 + dx, 100 + dy]];
    assert.deepEqual(auditBodies([{ net: 'SIG', trunk: null, drops: [], stub }], [box]), []);
  });
  test(`boxFromPins：${side} 同侧排针仍拦截穿过本体的走线`, () => {
    assert.ok(crossesBody([[100 + dx, 100 + dy], [100 - dx, 100 - dy]], box));
    assert.ok(endsInsideBody([[100, 100], [100 - dx / 10, 100 - dy / 10]], box));
  });
}

test('boxFromPins：方向缺失、未知、混合或与排列不符时保留双向厚度', () => {
  for (const sides of [[undefined, undefined, undefined], ['unknown', 'unknown', 'unknown'],
    ['left', 'right', 'left'], ['left', undefined, 'left'], ['top', 'top', 'top']]) {
    const pins = sides.map((side, i) => ({ x: 100, y: 90 + 10 * i, side }));
    assert.deepEqual(boxFromPins('J1', pins, 6), { designator: 'J1', minX: 94, maxX: 106, minY: 90, maxY: 110 });
  }
});
