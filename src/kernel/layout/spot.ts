/**
 * 放置避让：给一个期望坐标，找出**最近的、不与已占位置冲突的**落点。
 *
 * **为什么重写**：原来的 `avoidCollision` 只做一件事——发现冲突就 `x = hit.x + gap`，
 * 也就是**只会往右挪**。实测把一个本该在 (280,420) 的电阻一路推到 (600,420)，
 * 因为右边连续有器件。更糟的是它没有边界约束（可能挪出画布）、
 * 循环 12 次后如果还冲突就**硬放**，留下重叠。
 *
 * 新算法：以期望点为中心、按环向外扩，取第一个既空闲又在边界内的点。
 * 找不到就明确返回失败——让调用方决定（报错 / 放大画布），而不是偷偷塞一个重叠的。
 */

export type Spot = { x: number; y: number };
export type Occupied = Spot & { designator: string };

export type FindSpotOptions = {
  /** 两器件在这个方向的最小间隔 */
  gapX: number;
  gapY: number;
  /** 允许的落点范围（含端点）。不给则不限制 */
  bounds?: { minX: number; maxX: number; minY: number; maxY: number };
  /** 最多向外扩几圈（每圈 = 一个 gap） */
  maxRings?: number;
};

export type FindSpotResult = {
  x: number;
  y: number;
  /** 是否偏离了期望点 */
  adjusted: boolean;
  /** 是否找到了合法落点。false 说明扩到 maxRings 都没位置 */
  ok: boolean;
  /** 失败原因 */
  reason?: string;
  /** 扫描了几个候选（调试用） */
  tried?: number;
};

function conflicts(p: Spot, taken: Occupied[], gapX: number, gapY: number): Occupied | undefined {
  return taken.find((t) => Math.abs(t.x - p.x) < gapX && Math.abs(t.y - p.y) < gapY);
}

function inBounds(p: Spot, b?: FindSpotOptions['bounds']): boolean {
  if (!b) return true;
  return p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
}

/**
 * 找最近的空闲落点。
 *
 * 扫描顺序：半径 0 → maxRings 逐圈扩大，每圈取「正方形环」上的格点，
 * 按到期望点的**欧氏距离**排序（同一圈内先取近的）。
 * 这样结果是确定性的，不会像原实现那样有方向偏见。
 */
export function findSpot(
  wanted: Spot,
  taken: Occupied[],
  opts: FindSpotOptions,
): FindSpotResult {
  const { gapX, gapY } = opts;
  const maxRings = opts.maxRings ?? 8;

  // 半径 0：先试期望点本身
  if (!conflicts(wanted, taken, gapX, gapY) && inBounds(wanted, opts.bounds)) {
    return { x: wanted.x, y: wanted.y, adjusted: false, ok: true, tried: 1 };
  }

  let tried = 1;
  for (let ring = 1; ring <= maxRings; ring++) {
    // 生成这一圈的格点：(±ring, ±ring) 的正方环
    const candidates: Spot[] = [];
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        // 只取环边，不取内部（内部属于更小的 ring，已经试过）
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        candidates.push({ x: wanted.x + dx * gapX, y: wanted.y + dy * gapY });
      }
    }
    // 环内按到期望点的距离排序（斜向的比正向的远，但都试）
    candidates.sort((a, b) => {
      const da = Math.hypot(a.x - wanted.x, a.y - wanted.y);
      const db = Math.hypot(b.x - wanted.x, b.y - wanted.y);
      return da - db || a.x - b.x || a.y - b.y;
    });

    for (const c of candidates) {
      tried++;
      if (!conflicts(c, taken, gapX, gapY) && inBounds(c, opts.bounds)) {
        return { x: c.x, y: c.y, adjusted: true, ok: true, tried };
      }
    }
  }

  return {
    x: wanted.x,
    y: wanted.y,
    adjusted: false,
    ok: false,
    reason: `以 (${wanted.x},${wanted.y}) 为中心扩了 ${maxRings} 圈（每圈 ${gapX}×${gapY}）都没找到空位，已占 ${taken.length} 个器件。放宽画布或先删掉不用的器件`,
    tried,
  };
}