import assert from 'node:assert/strict';
import test from 'node:test';
import { routeOnGrid, simplifyPath, pathLength, pathToSegs } from '../src/lceda/router.ts';

const bounds = { minX: 0, minY: 0, maxX: 200, maxY: 200 };

test('路由：直线可达时不绕路', () => {
  const r = routeOnGrid({
    start: { x: 20, y: 20 },
    end: { x: 180, y: 20 },
    net: 'N1',
    traces: [],
    pads: [],
    bounds,
    step: 10,
  });
  assert.ok(r.path, '应找到路径');
  // 起终点精确
  assert.equal(r.path![0]!.x, 20);
  assert.equal(r.path![r.path!.length - 1]!.x, 180);
  // 直线距离约 160，绕路不应超过 1.6 倍
  assert.ok(pathLength(r.path!) < 160 * 1.6, `长度 ${pathLength(r.path!)} 过长`);
});

test('路由：遇到阻挡会绕开（不是穿过去）', () => {
  // 中间放一堵竖墙（焊盘），从左侧到右侧
  const wall: Array<{ x: number; y: number; w: number; h: number; net: string }> = [];
  for (let y = 40; y <= 160; y += 20) {
    wall.push({ x: 100, y, w: 20, h: 20, net: 'OTHER' });
  }
  const r = routeOnGrid({
    start: { x: 20, y: 100 },
    end: { x: 180, y: 100 },
    net: 'N1',
    traces: [],
    pads: wall,
    bounds,
    step: 10,
  });
  assert.ok(r.path, '应能找到绕行路径');
  // 路径不能穿过墙体中心 x≈100 且 y 在 40..160 之间
  for (const p of r.path!) {
    const inWall = Math.abs(p.x - 100) < 15 && p.y > 30 && p.y < 170;
    assert.ok(!inWall, `点 (${p.x},${p.y}) 穿过了墙体`);
  }
});

test('路由：完全封闭时如实返回 null（不画违规线）', () => {
  // 把终点用障碍围死
  const cage: Array<{ x: number; y: number; w: number; h: number; net: string }> = [];
  for (let d = -40; d <= 40; d += 10) {
    cage.push({ x: 180 + d, y: 40, w: 12, h: 12, net: 'OTHER' });
    cage.push({ x: 180 + d, y: 60, w: 12, h: 12, net: 'OTHER' });
    cage.push({ x: 140, y: 40 + d / 2, w: 12, h: 12, net: 'OTHER' });
    cage.push({ x: 220, y: 40 + d / 2, w: 12, h: 12, net: 'OTHER' });
  }
  const r = routeOnGrid({
    start: { x: 20, y: 50 },
    end: { x: 180, y: 50 },
    net: 'N1',
    traces: [],
    pads: cage,
    bounds,
    step: 5,
    maxNodes: 50_000,
  });
  assert.equal(r.path, null, '被围死时应返回 null');
});

test('路由：同网络的障碍不算障碍', () => {
  const pad = [{ x: 100, y: 100, w: 30, h: 30, net: 'N1' }];
  const r = routeOnGrid({
    start: { x: 20, y: 100 },
    end: { x: 180, y: 100 },
    net: 'N1',
    traces: [],
    pads: pad,
    bounds,
    step: 10,
  });
  assert.ok(r.path, '同网络焊盘不该挡住自己的网络');
  // 应该基本是直线
  assert.ok(pathLength(r.path!) < 160 * 1.5);
});

test('路由：已有走线会成为障碍', () => {
  // 一堵竖墙（不同网络的走线），但上下留出通道
  const traces = [{ x1: 100, y1: 40, x2: 100, y2: 160, net: 'OTHER' }];
  const r = routeOnGrid({
    start: { x: 20, y: 100 },
    end: { x: 180, y: 100 },
    net: 'N1',
    traces,
    pads: [],
    bounds,
    step: 10,
  });
  assert.ok(r.path, '应能绕开已有走线');
  // 路径不能穿过 x≈100 且 y 在 40..160 之间的墙
  for (const p of r.path!) {
    const inWall = Math.abs(p.x - 100) < 12 && p.y > 45 && p.y < 155;
    assert.ok(!inWall, `点 (${p.x},${p.y}) 穿过了走线`);
  }
  // 必须绕行，所以长度明显大于直线 160
  assert.ok(pathLength(r.path!) > 160, '绕行后长度应超过直线距离');
});

test('路由：起点被障碍压住时能逃逸出来（不死锁）', () => {
  // 走线正好经过起点
  const traces = [{ x1: 0, y1: 100, x2: 200, y2: 100, net: 'OTHER' }];
  const r = routeOnGrid({
    start: { x: 20, y: 100 },
    end: { x: 180, y: 60 },
    net: 'N1',
    traces,
    pads: [],
    bounds,
    step: 10,
  });
  assert.ok(r.path, '起点落在障碍上时不应死锁');
});

test('简化：去掉共线中间点', () => {
  const pts = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 0 },
    { x: 20, y: 10 },
  ];
  const s = simplifyPath(pts);
  assert.equal(s.length, 3, `期望 3 点，实际 ${s.length}`);
  assert.deepEqual(s[0], { x: 0, y: 0 });
  assert.deepEqual(s[1], { x: 20, y: 0 });
  assert.deepEqual(s[2], { x: 20, y: 10 });
});

test('路径转线段', () => {
  const segs = pathToSegs([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], 'N1');
  assert.equal(segs.length, 2);
  assert.equal(segs[0]!.net, 'N1');
  assert.equal(segs[1]!.x2, 10);
  assert.equal(segs[1]!.y2, 10);
});