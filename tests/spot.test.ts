import assert from 'node:assert/strict';
import test from 'node:test';
import { findSpot, type Occupied } from '../src/kernel/layout/spot.ts';

/**
 * 放置避让。
 *
 * 旧实现（`avoidCollision`）只做 `x = hit.x + gap`：
 *  · **只会往右挪**，右边有器件就一路往右跑（实测 280 → 600）
 *  · 没有边界约束，可能挪出画布
 *  · 循环 12 次后仍冲突就硬放，留下重叠
 */

const GAP = { gapX: 200, gapY: 200 };

test('没有冲突：原地不动', () => {
  const r = findSpot({ x: 280, y: 420 }, [], GAP);
  assert.deepEqual([r.x, r.y, r.adjusted, r.ok], [280, 420, false, true]);
});

test('间距正好等于 gap：不算冲突', () => {
  // 距 200 = gapX，刚好够，不该被推开
  const r = findSpot({ x: 280, y: 420 }, [{ designator: 'R1', x: 480, y: 420 }], GAP);
  assert.equal(r.adjusted, false);
  assert.deepEqual([r.x, r.y], [280, 420]);
});

test('右侧有冲突：往最近空位挪，不会一路往右跑', () => {
  // 旧实现会算成 400+200=600，新实现在 (80,420) 找到等距空位
  const taken: Occupied[] = [{ designator: 'R1', x: 400, y: 420 }];
  const r = findSpot({ x: 280, y: 420 }, taken, GAP);
  assert.equal(r.ok, true);
  assert.equal(r.adjusted, true);
  const d = Math.abs(r.x - 280);
  assert.ok(d >= 200 - 1, `应挪够一个 gap，实际挪了 ${d}`);
  assert.ok(r.x < 400, '不该往右跑到旧位置之后');
});

test('四周都被占：明确失败，不硬放', () => {
  // 中心周围 5×5 全占满
  const crowded: Occupied[] = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      crowded.push({ designator: 'X', x: 280 + dx * 200, y: 420 + dy * 200 });
    }
  }
  const r = findSpot({ x: 280, y: 420 }, crowded, { ...GAP, maxRings: 2 });
  assert.equal(r.ok, false, '扩完 maxRings 都没位置时必须报失败');
  assert.ok(r.reason && r.reason.length > 20, '失败要给出可执行的说明');
  assert.match(r.reason!, /没找到空位/);
});

test('有边界约束：结果必须落在界内', () => {
  const bounds = { minX: 0, maxX: 500, minY: 0, maxY: 500 };
  const r = findSpot({ x: 100, y: 100 }, [{ designator: 'X', x: 120, y: 100 }], {
    ...GAP,
    bounds,
  });
  assert.equal(r.ok, true);
  assert.ok(
    r.x >= bounds.minX && r.x <= bounds.maxX && r.y >= bounds.minY && r.y <= bounds.maxY,
    `落点 (${r.x},${r.y}) 跑出边界`,
  );
});

test('边界太小、外面虽有位也不取', () => {
  // 只有 (100,100) 附近这一个位置，但它被占了；周围都在界外
  const tiny = { minX: 50, maxX: 150, minY: 50, maxY: 150 };
  const r = findSpot({ x: 100, y: 100 }, [{ designator: 'X', x: 100, y: 100 }], {
    gapX: 200,
    gapY: 200,
    bounds: tiny,
    maxRings: 3,
  });
  assert.equal(r.ok, false, '界外有空位也不能用');
});

test('结果确定性：同样输入两次结果一致', () => {
  const taken: Occupied[] = [{ designator: 'A', x: 400, y: 420 }];
  const r1 = findSpot({ x: 280, y: 420 }, taken, GAP);
  const r2 = findSpot({ x: 280, y: 420 }, taken, GAP);
  assert.deepEqual([r1.x, r1.y], [r2.x, r2.y]);
});

test('多个器件时命中第一个完全无冲突的位置', () => {
  const taken: Occupied[] = [
    { designator: 'A', x: 400, y: 420 },
    { designator: 'B', x: 280, y: 300 },
    { designator: 'C', x: 80, y: 420 },
  ];
  const r = findSpot({ x: 280, y: 420 }, taken, GAP);
  assert.equal(r.ok, true);
  // 结果必须与所有已占位置都不冲突
  for (const t of taken) {
    assert.ok(
      Math.abs(t.x - r.x) >= GAP.gapX || Math.abs(t.y - r.y) >= GAP.gapY,
      `落点 (${r.x},${r.y}) 与 ${t.designator}(${t.x},${t.y}) 仍然冲突`,
    );
  }
});

test('maxRings 控制搜索范围：0 圈就只试原点', () => {
  // 原点被占，且不允许外扩 → 必须失败
  const r = findSpot({ x: 280, y: 420 }, [{ designator: 'X', x: 280, y: 420 }], {
    ...GAP,
    maxRings: 0,
  });
  assert.equal(r.ok, false, 'maxRings=0 时只该试原点');
  assert.equal(r.tried, 1);
});

test('maxRings 越大，tried 的候选越多', () => {
  // 中心周围一圈都放上（正十字 + 斜向），逼它往更外找
  const taken: Occupied[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      taken.push({ designator: 'X', x: 280 + dx * 200, y: 420 + dy * 200 });
    }
  }
  const r1 = findSpot({ x: 280, y: 420 }, taken, { ...GAP, maxRings: 1 });
  const r3 = findSpot({ x: 280, y: 420 }, taken, { ...GAP, maxRings: 4 });
  // 扩更多圈时要么找到（ok），要么试得更多；总之 tried 不会更少
  assert.ok((r3.tried ?? 0) >= (r1.tried ?? 0), '扩大搜索范围后 tried 不该减少');
  if (r3.ok) {
    // 找到了就要保证与所有已占位置不冲突
    for (const t of taken) {
      assert.ok(
        Math.abs(t.x - r3.x) >= GAP.gapX || Math.abs(t.y - r3.y) >= GAP.gapY,
        `落点与 ${t.designator} 冲突`,
      );
    }
  }
});