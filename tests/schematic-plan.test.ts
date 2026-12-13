import test from 'node:test';
import assert from 'node:assert/strict';
import { planSchematicLayout, type LayoutPin } from '../src/lceda/schematic-plan.ts';

function pin(ref: string, x: number, y: number, side = 'left'): LayoutPin {
  return { ref, geom: { pinId: ref, pinNumber: ref.split('.')[1]!, pinName: ref, x, y, side, length: 20 } };
}

test('邻近引脚的网络分开布局，标签落在引线锚点', () => {
  const first = [pin('J1.1', 165, 684), pin('J2.1', 500, 684)];
  const second = [pin('J1.2', 165, 678), pin('J2.2', 500, 678)];
  const result = planSchematicLayout(
    [{ name: 'CC1', pins: first }, { name: 'CC2', pins: second }],
    [...first, ...second], [], [],
  );
  assert.equal(result.ok, false, '6 单位间距在规划保护范围内，必须明确拒绝几何方案');
  second[0]!.geom.y = 654;
  second[1]!.geom.y = 654;
  const safe = planSchematicLayout([{ name: 'CC1', pins: first }, { name: 'CC2', pins: second }],
    [...first, ...second], [], []);
  assert.ok(safe.ok);
  for (const layout of safe.layouts) assert.deepEqual(layout.labelAt, layout.stub?.[0]);
});

test('没有可用走线时拒绝盖在既有异网线上', () => {
  const point = pin('J1.1', 120, 600);
  const result = planSchematicLayout([{ name: 'CC1', pins: [point] }], [point], [],
    [{ net: 'GND', points: [{ x: 100, y: 600 }, { x: 120, y: 600 }] }]);
  assert.deepEqual(result, { ok: false, net: 'CC1' });
});

test('有贯穿阻挡时用同名标签连接两段局部出线', () => {
  const pins = [pin('J1.1', 100, 600), pin('J2.1', 500, 600, 'right')];
  const result = planSchematicLayout([{ name: 'CC1', pins }], pins, [],
    [{ net: 'GND', points: [{ x: 300, y: 0 }, { x: 300, y: 1000 }] }]);
  assert.ok(result.ok);
  assert.equal(result.layouts.length, 2);
  assert.ok(result.layouts.every(layout => layout.net === 'CC1' && !layout.trunk && layout.labelAt));
});

test('密集同侧的 Type-C 引脚保留四个独立网络的出线空间', () => {
  const nets = [
    { name: 'VBUS_5V', pins: [pin('T1.A9', 580, 480), pin('T1.B9', 580, 510), pin('B1.1', 80, 505)] },
    { name: 'GND', pins: [pin('T1.A12', 580, 470), pin('T1.B12', 580, 520),
      pin('B1.2', 80, 495), pin('R1.2', 340, 650, 'right'), pin('R2.2', 340, 300, 'right')] },
    { name: 'CC1', pins: [pin('T1.A5', 580, 500), pin('R1.1', 300, 650)] },
    { name: 'CC2', pins: [pin('T1.B5', 580, 490), pin('R2.1', 300, 300)] },
  ];
  const obstacle = { designator: 'T1', minX: 580, maxX: 680, minY: 470, maxY: 520 };
  const result = planSchematicLayout(nets, nets.flatMap(net => net.pins), [obstacle], []);
  assert.ok(result.ok);
  assert.deepEqual(new Set(result.layouts.flatMap(entry => entry.refs)), new Set(nets.flatMap(net => net.pins.map(p => p.ref))));
});
