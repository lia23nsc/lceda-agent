import assert from 'node:assert/strict';
import test from 'node:test';
import { lineLineDistance, segmentsIntersect } from '../src/kernel/checker/geometry.ts';
import { simplifyPathSafe, routeOnGrid } from '../src/lceda/router.ts';

// ---------------------------------------------------------------------------
// DRC 度量：交叉必须能测出来
// ---------------------------------------------------------------------------

test('线线距离：交叉的线段距离为 0（端点法测不出来）', () => {
  // 两条对角线在中点交叉
  const a = { x1: 0, y1: 0, x2: 100, y2: 100, width: 10, layerId: 1, netName: 'A' };
  const b = { x1: 0, y1: 100, x2: 100, y2: 0, width: 10, layerId: 1, netName: 'B' };
  assert.equal(lineLineDistance(a, b), 0, '交叉必须判 0');
});

test('线线距离：平行不重叠时按边到边计算', () => {
  const a = { x1: 0, y1: 0, x2: 100, y2: 0, width: 10, layerId: 1, netName: 'A' };
  const b = { x1: 0, y1: 30, x2: 100, y2: 30, width: 10, layerId: 1, netName: 'B' };
  // 中心距 30，各半宽 5 → 边到边 20
  assert.ok(Math.abs(lineLineDistance(a, b) - 20) < 0.01, `期望 20，实际 ${lineLineDistance(a, b)}`);
});

test('线段相交判定：共线重叠也算相交', () => {
  assert.ok(segmentsIntersect(0, 0, 100, 0, 50, 0, 150, 0), '共线重叠应判相交');
  assert.ok(segmentsIntersect(0, 0, 100, 0, 50, -10, 50, 10), 'T 形相交应判相交');
  assert.ok(!segmentsIntersect(0, 0, 100, 0, 0, 10, 100, 10), '平行不应判相交');
});

// ---------------------------------------------------------------------------
// 路径简化：不能穿过障碍
// ---------------------------------------------------------------------------

test('简化：拉直时不会穿过障碍（否则会与别的网络重叠）', () => {
  // 一条绕过障碍的折线：从(0,0)向下绕到(100,0)
  const path = [
    { x: 0, y: 0 },
    { x: 0, y: 50 },
    { x: 50, y: 50 },
    { x: 100, y: 50 },
    { x: 100, y: 0 },
  ];
  // 障碍：中间 x=50、y 0..40 的区域（如果直接连(0,0)-(100,0) 会穿过）
  const blocked = (x1: number, y1: number, x2: number, y2: number): boolean => {
    const n = 40;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = x1 + (x2 - x1) * t;
      const y = y1 + (y2 - y1) * t;
      if (Math.abs(x - 50) < 8 && y > -8 && y < 45) return true;
    }
    return false;
  };
  const simple = simplifyPathSafe(path, blocked);
  // 简化后不能出现「(0,0) 直接连 (100,0)」这种穿障碍的段
  for (let i = 0; i + 1 < simple.length; i++) {
    assert.ok(
      !blocked(simple[i]!.x, simple[i]!.y, simple[i + 1]!.x, simple[i + 1]!.y),
      `段 (${simple[i]!.x},${simple[i]!.y})→(${simple[i + 1]!.x},${simple[i + 1]!.y}) 穿过了障碍`,
    );
  }
  // 起终点必须保持
  assert.deepEqual(simple[0], { x: 0, y: 0 });
  assert.deepEqual(simple[simple.length - 1], { x: 100, y: 0 });
});

test('简化：无障碍时可以拉成直线', () => {
  const path = [
    { x: 0, y: 0 },
    { x: 10, y: 1 },
    { x: 20, y: 0 },
    { x: 30, y: 1 },
  ];
  const s = simplifyPathSafe(path, () => false);
  assert.equal(s.length, 2, `无障碍应简化为 2 点，实际 ${s.length}`);
});

// ---------------------------------------------------------------------------
// 端到端：A* 的路径本身不穿障碍
// ---------------------------------------------------------------------------

test('A* 输出的路径不穿过障碍', () => {
  const bounds = { minX: 0, minY: 0, maxX: 300, maxY: 300 };
  // 中间一堵墙，留缺口
  const wall: Array<{ x: number; y: number; w: number; h: number; net: string }> = [];
  for (let y = 0; y <= 240; y += 20) {
    wall.push({ x: 150, y, w: 20, h: 20, net: 'OTHER' });
  }
  const r = routeOnGrid({
    start: { x: 30, y: 150 },
    end: { x: 270, y: 150 },
    net: 'N1',
    traces: [],
    pads: wall,
    bounds,
    step: 10,
    clearance: 6,
    width: 10,
  });
  assert.ok(r.path, '应找到绕行路径');
  // 路径每一段都不能穿过墙体（x≈150 且 y<250）
  for (let i = 0; i + 1 < r.path!.length; i++) {
    const a = r.path![i]!;
    const b = r.path![i + 1]!;
    const n = Math.max(2, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 5));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      const inWall = Math.abs(x - 150) < 25 && y < 255;
      assert.ok(!inWall, `段穿过墙体：点 (${x.toFixed(1)},${y.toFixed(1)})`);
    }
  }
});