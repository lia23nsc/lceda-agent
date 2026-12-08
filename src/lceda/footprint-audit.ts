/**
 * 封装体检：检查一个封装的焊盘是否物理重叠。
 *
 * **为什么需要独立体检**：
 * - B 路径的本地库器件已经在生成期归一化过（`normalizePadSize`），但 Agent 未必知道
 * - A 路径用的是**官方库**器件，它们的封装我们改不了 —— 但可以**提前发现**
 * - 实测本地库里 26 个器件有 4 个（15%）焊盘比引脚间距还大，C14289 甚至重叠 93.6mil
 *
 * 放上板才发现就晚了（板子一片短路）。所以在**放置前**就能查，是 Agent 选型阶段该有的信息。
 *
 * 数据来源：`LIB_Footprint.getGeometry(footprintUuid, libraryUuid)` 返回的 `pads`，
 * 带 padNumber / x / y / width / height，够算重叠。
 */

export type FootprintPad = {
  num: string;
  x: number;
  y: number;
  w: number;
  h: number;
  shape?: string;
};

export type PadOverlap = {
  a: string;
  b: string;
  /** 两焊盘中心的 x / y 距离 */
  dx: number;
  dy: number;
  /** 要避免重叠，dy 至少要到多少（或 dx，看哪轴压住） */
  need: number;
  /** 哪个轴被压住 */
  axis: 'x' | 'y';
  /** 重叠深度（mil） */
  depth: number;
};

export type FootprintAudit = {
  pads: number;
  /** 引脚间距（取较挤的那根轴；没有相邻引脚时是 null） */
  pitch: { x: number | null; y: number | null };
  /** 最大焊盘尺寸 */
  maxPad: { w: number; h: number };
  /** 发现的焊盘重叠 */
  overlaps: PadOverlap[];
  /** 体检结论 */
  verdict: 'ok' | 'overlap';
  /** 可直接给用户看的说明 */
  message: string;
};

/**
 * 纯函数体检：给定焊盘列表，算出重叠情况。
 *
 * 拆出来是为了能单测——不需要连 EDA 就能验算逻辑。
 */
export function auditPads(pads: FootprintPad[]): FootprintAudit {
  const usable = pads.filter((p) => p.w > 0 && p.h > 0);
  if (usable.length === 0) {
    return {
      pads: 0,
      pitch: { x: null, y: null },
      maxPad: { w: 0, h: 0 },
      overlaps: [],
      verdict: 'ok',
      message: '没有可用的焊盘尺寸信息，无法体检',
    };
  }

  // 引脚间距：只统计「另一轴几乎对齐」的焊盘对（那才是相邻引脚）
  let minDx = Infinity;
  let minDy = Infinity;
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const dx = Math.abs(usable[i]!.x - usable[j]!.x);
      const dy = Math.abs(usable[i]!.y - usable[j]!.y);
      if (dx > 0.01 && dy < 1) minDx = Math.min(minDx, dx);
      if (dy > 0.01 && dx < 1) minDy = Math.min(minDy, dy);
    }
  }

  const overlaps: PadOverlap[] = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i]!;
      const b = usable[j]!;
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      const needX = (a.w + b.w) / 2;
      const needY = (a.h + b.h) / 2;
      if (dx >= needX || dy >= needY) continue; // 矩形不相交
      // 判断「缩哪个轴更可行」时不能只看重叠深度——还要看缩完是否还有尺寸。
      // 踩过的坑：两个焊盘 y 完全对齐（dy=0）时，缩 y 需要把高度缩到 0（不可能），
      // 但按「深度小的轴」会选 y，报出一个永远修不好的方向。
      //
      // 正确做法：算每轴「缩到刚好不重叠时，自己的尺寸要变成多少」：
      //   (selfSize + otherSize) / 2 <= centerDist  →  selfSize <= 2*centerDist - otherSize
      // 结果 <= 0 说明这个轴根本不可行，排除掉。
      const fitX = 2 * dx - b.w; // a 的宽度最多能到多少（x 轴）
      const fitY = 2 * dy - b.h; // a 的高度最多能到多少（y 轴）
      const okX = fitX > 0;
      const okY = fitY > 0;
      let axis: 'x' | 'y';
      if (okX && okY) {
        // 两轴都可行 → 选重叠浅的（改动小）
        axis = needY - dy <= needX - dx ? 'y' : 'x';
      } else if (okX) {
        axis = 'x';
      } else if (okY) {
        axis = 'y';
      } else {
        // 两轴都缩不了（焊盘中心几乎重合）——这是彻底废掉的封装
        axis = needY - dy <= needX - dx ? 'y' : 'x';
      }
      const depthX = needX - dx;
      const depthY = needY - dy;
      overlaps.push({
        a: a.num,
        b: b.num,
        dx: Number(dx.toFixed(2)),
        dy: Number(dy.toFixed(2)),
        need: Number((axis === 'y' ? needY : needX).toFixed(2)),
        axis,
        depth: Number((axis === 'y' ? depthY : depthX).toFixed(2)),
      });
    }
  }

  const maxPad = {
    w: Math.max(...usable.map((p) => p.w)),
    h: Math.max(...usable.map((p) => p.h)),
  };
  const pitch = {
    x: Number.isFinite(minDx) ? Number(minDx.toFixed(2)) : null,
    y: Number.isFinite(minDy) ? Number(minDy.toFixed(2)) : null,
  };

  if (overlaps.length === 0) {
    return {
      pads: usable.length,
      pitch,
      maxPad,
      overlaps,
      verdict: 'ok',
      message: `${usable.length} 个焊盘无重叠（焊盘最大 ${maxPad.w.toFixed(1)}x${maxPad.h.toFixed(1)}mil）`,
    };
  }

  // 挑最严重的一条写进 message，让用户一眼看到问题多大
  const worst = overlaps.reduce((m, o) => (o.depth > m.depth ? o : m), overlaps[0]!);
  return {
    pads: usable.length,
    pitch,
    maxPad,
    overlaps,
    verdict: 'overlap',
    message:
      `**焊盘物理重叠 ${overlaps.length} 对**，最严重的是 ${worst.a} 与 ${worst.b} ` +
      `沿 ${worst.axis} 轴压进 ${worst.depth}mil（要 ${worst.need}mil 才不碰）` +
      (worst.axis === 'y' && pitch.y !== null
        ? `；引脚间距只有 ${pitch.y}mil，而焊盘高 ${Math.max(maxPad.h).toFixed(1)}mil`
        : '') +
      '。这种封装放上板就是短路',
  };
}