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

const sheet = { minX: 50, maxX: 450, minY: 100, maxY: 400 };

test('图框约束覆盖导线与标签，旧接口保留无边界行为', () => {
  for (const x of [65, 75]) {
    const point = pin('J1.1', x, 250);
    const nets = [{ name: 'SWCLK', pins: [point] }];
    assert.ok(planSchematicLayout(nets, [point], [], []).ok);
    assert.deepEqual(planSchematicLayout(nets, [point], [], [], sheet), { ok: false, net: 'SWCLK' });
  }
});

test('左出和下出的长网标给自己的引脚留白，旧接口保持原出线长度', () => {
  for (const name of ['SWCLK', 'BOOT0', 'NRST']) {
    for (const side of ['left', 'bottom']) {
      const point = pin('U1.1', 200, 250, side);
      const nets = [{ name, pins: [point] }];
      const old = planSchematicLayout(nets, [point], [], []);
      assert.ok(old.ok);
      assert.deepEqual(old.layouts[0]!.labelAt, side === 'left' ? [180, 250] : [200, 230]);
      const result = planSchematicLayout(nets, [point], [], [], sheet);
      assert.ok(result.ok);
      assert.deepEqual(result.layouts[0]!.labelAt, side === 'left' ? [165, 250] : [200, 215]);
    }
  }
});

test('横向文字向右伸展，竖向文字向上伸展，锚点在图框内仍可能越界', () => {
  for (const point of [pin('J1.1', 410, 250, 'right'), pin('J1.1', 200, 360, 'top')]) {
    const result = planSchematicLayout([{ name: 'SWCLK', pins: [point] }], [point], [], [], sheet);
    assert.deepEqual(result, { ok: false, net: 'SWCLK' });
  }
});

test('导线本身可通过时，长网标也不能跨越异网线', () => {
  const point = pin('J1.1', 200, 250, 'right');
  const result = planSchematicLayout([{ name: 'SWCLK', pins: [point] }], [point], [],
    [{ net: 'SDA', points: [{ x: 240, y: 200 }, { x: 240, y: 300 }] }], sheet);
  assert.deepEqual(result, { ok: false, net: 'SWCLK' });
});

test('右侧密集引脚在相邻器件前为两个长网标同时留出空间', () => {
  const nets = [
    { name: 'VCC', pins: [pin('U1.36', 200, 235, 'right'), pin('C5.1', 120, 340), pin('C6.1', 320, 240)] },
    { name: 'GND', pins: [pin('U1.35', 200, 225, 'right'), pin('R1.2', 120, 140, 'right'), pin('J3.2', 320, 135)] },
    { name: 'SWDIO', pins: [pin('U1.34', 200, 215, 'right')] },
    { name: 'SWCLK', pins: [pin('U1.37', 200, 245, 'right')] },
  ];
  const result = planSchematicLayout(nets, nets.flatMap(net => net.pins), [], [], sheet);
  assert.ok(result.ok);
  for (const name of ['SWDIO', 'SWCLK']) {
    const [x] = result.layouts.find(l => l.net === name)!.labelAt!;
    assert.ok(x + 30 < 300, '长网标应留在相邻电容短线之前');
  }
});

test('横向脚直出后电源向上、地向下，普通信号保持水平', () => {
  for (const [name, dy] of [['VCC', 20], ['3V3', 20], ['GND', -20], ['SWDIO', 0]] as const) {
    const point = pin('U1.1', 200, 250);
    const result = planSchematicLayout([{ name, pins: [point] }], [point], [], [], sheet);
    assert.ok(result.ok);
    const l = result.layouts[0]!;
    assert.deepEqual(l.labelAt, [dy ? 180 : 165, 250 + dy]);
    assert.deepEqual(l.stub?.[0], l.labelAt);
    assert.ok([l.stub, ...l.drops].some(s => s && s[0][1] === 250 && s[1][1] === 250));
  }
});

test('靠近上边界时电源改为安全直出', () => {
  const point = pin('U1.1', 200, 390);
  const result = planSchematicLayout([{ name: 'VDD', pins: [point] }], [point], [], [], sheet);
  assert.ok(result.ok);
  assert.deepEqual(result.layouts[0]!.labelAt, [180, 390]);
});

test('密集排针让出调试信号的出线和标签空间，远处地线仍向下', () => {
  const nets = [
    { name: 'GND', pins: [pin('J2.2', 400, 345), pin('J3.2', 180, 135)] },
    { name: 'SWDIO', pins: [pin('J2.3', 400, 335)] },
    { name: 'SWCLK', pins: [pin('J2.4', 400, 325)] },
  ];
  const pins = nets.flatMap(net => net.pins);
  const result = planSchematicLayout(nets, pins, [], [], sheet);
  assert.ok(result.ok);
  const layout = (ref: string) => result.layouts.find(l => l.refs.includes(ref))!;
  assert.deepEqual(layout('J3.2').labelAt, [160, 115]);
  assert.equal(layout('J2.2').labelAt?.[1], 345);
  const [data, clock] = ['J2.3', 'J2.4'].map(ref => layout(ref).labelAt!);
  assert.equal(data![1], 335);
  assert.equal(clock![1], 325);
  assert.ok(Math.abs(data![0] - clock![0]) > 30);
});
