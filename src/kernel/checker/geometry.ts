/**
 * PCB 几何提取：把 eprj3 的 PCB 文档转成可计算的几何模型。
 *
 * 单位：PCB 族统一 **mil**（与外层 API 的 0.01inch 差 10 倍）。
 * 这里不做任何单位换算，保持 mil；比较阈值时也统一用 mil。
 */

import { parseRecords } from '../../lib/eprj3/record.ts';

export const MM_PER_MIL = 0.0254;

/** mm → mil */
export function mm2mil(mm: number): number {
  return mm / MM_PER_MIL;
}
/** mil → mm */
export function mil2mm(mil: number): number {
  return mil * MM_PER_MIL;
}

export type GeomPad = {
  num: string;
  netName: string;
  layerId: number;
  /** 中心（mil） */
  x: number;
  y: number;
  /** 尺寸（mil） */
  w: number;
  h: number;
  shape: 'ELLIPSE' | 'RECT';
};

export type GeomLine = {
  layerId: number;
  netName: string;
  width: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export type GeomBoard = {
  /** 板框闭合路径（mil） */
  path: Array<{ x: number; y: number }>;
  bbox: { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number };
};

export type GeomVia = {
  /** 所属网络（空串表示未分配） */
  netName: string;
  x: number;
  y: number;
  /** 外径（mil） */
  diameter: number;
  /** 孔径（mil） */
  hole: number;
  layerId: number | null;
  /** 过孔实际穿过的铜层，按物理顺序排列。跨度未证实时为 null。 */
  copperSpan?: number[] | null;
};

export type PcbGeometry = {
  pads: GeomPad[];
  lines: GeomLine[];
  board: GeomBoard | null;
  /** 工程无法提供可信层数时为 null。 */
  layerCount: number | null;
  /** DRC 会查过孔压焊盘 / 过孔互压 */
  vias?: GeomVia[];
};

type Doc = {
  uuid: string;
  docType: string;
  atoms: Array<{ type: string; id?: string; payload: Record<string, unknown> }>;
};

function parseDocs(text: string): Doc[] {
  const docs: Doc[] = [];
  let cur: Doc | null = null;
  for (const rec of parseRecords(text)) {
    if (rec.head.type === 'DOCHEAD') {
      const h = rec.payload as { uuid?: string; docType?: string };
      cur = { uuid: String(h.uuid ?? ''), docType: String(h.docType ?? ''), atoms: [] };
      docs.push(cur);
      continue;
    }
    if (!cur || rec.payload === '' || typeof rec.payload !== 'object' || rec.payload === null) continue;
    cur.atoms.push({
      type: rec.head.type,
      ...(rec.head.id ? { id: rec.head.id } : {}),
      payload: rec.payload as Record<string, unknown>,
    });
  }
  return docs;
}

/** 从 PCB 文档提取几何 */
export function extractGeometry(text: string): PcbGeometry {
  const docs = parseDocs(text);
  const pcb = docs.find((d) => d.docType.toUpperCase() === 'PCB');
  if (!pcb) return { pads: [], lines: [], board: null, layerCount: 0 };

  const pads: GeomPad[] = [];
  const lines: GeomLine[] = [];
  let board: GeomBoard | null = null;
  const layerCodes = new Set<number>();

  for (const a of pcb.atoms) {
    if (a.type === 'LAYER') {
      const idStr = a.id ?? '';
      try {
        const arr = JSON.parse(idStr) as [string, number];
        if (Array.isArray(arr) && arr[0] === 'LAYER') layerCodes.add(arr[1]);
      } catch {
        // 非法 id 忽略
      }
      continue;
    }

    if (a.type === 'PAD') {
      const dp = a.payload.defaultPad as { padType?: string; width?: number; height?: number } | undefined;
      pads.push({
        num: String(a.payload.num ?? ''),
        netName: String(a.payload.netName ?? ''),
        layerId: Number(a.payload.layerId ?? 0),
        x: Number(a.payload.centerX ?? 0),
        y: Number(a.payload.centerY ?? 0),
        w: Number(dp?.width ?? 0),
        h: Number(dp?.height ?? 0),
        shape: dp?.padType === 'RECT' ? 'RECT' : 'ELLIPSE',
      });
      continue;
    }

    if (a.type === 'LINE') {
      lines.push({
        layerId: Number(a.payload.layerId ?? 0),
        netName: String(a.payload.netName ?? ''),
        width: Number(a.payload.width ?? 0),
        x1: Number(a.payload.startX ?? 0),
        y1: Number(a.payload.startY ?? 0),
        x2: Number(a.payload.endX ?? 0),
        y2: Number(a.payload.endY ?? 0),
      });
      continue;
    }

    if (a.type === 'BOARD') {
      const raw = a.payload.path as Array<[string, number, number]> | undefined;
      if (Array.isArray(raw)) {
        const pts = raw
          .filter((p) => Array.isArray(p) && p.length >= 3 && p[0] === 'L')
          .map((p) => ({ x: Number(p[1]), y: Number(p[2]) }));
        if (pts.length >= 3) {
          const xs = pts.map((p) => p.x);
          const ys = pts.map((p) => p.y);
          const minX = Math.min(...xs);
          const minY = Math.min(...ys);
          const maxX = Math.max(...xs);
          const maxY = Math.max(...ys);
          board = { path: pts, bbox: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY } };
        }
      }
    }
  }

  return { pads, lines, board, layerCount: layerCodes.size };
}

// ---------------------------------------------------------------------------
// 几何原语
// ---------------------------------------------------------------------------

/** 焊盘的有效半径（用外接圆的保守估计，用于间距判定） */
export function padRadius(p: GeomPad): number {
  return Math.sqrt((p.w / 2) ** 2 + (p.h / 2) ** 2);
}

/**
 * 两个焊盘之间的最小间距。
 *
 * RECT 用 **AABB 距离**（矩形到矩形），ELLIPSE 用圆近似。
 *
 * 之前一律用「中心距 − 双方外接圆半径」，对外接圆来说过于保守：
 * 实测 23.6×39.4 与 55.5×53.1 两个矩形焊盘中心距 61.2 mil，
 * 外接圆半径和 61.3 mil → 算出间距 0（误报），而矩形实际相距 17.15 mil（0.44mm，合规）。
 */
export function padDistance(a: GeomPad, b: GeomPad): number {
  const isRect = a.shape === 'RECT' && b.shape === 'RECT';
  if (isRect) {
    const dx = Math.max(0, Math.abs(a.x - b.x) - (a.w + b.w) / 2);
    const dy = Math.max(0, Math.abs(a.y - b.y) - (a.h + b.h) / 2);
    return Math.hypot(dx, dy);
  }
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  return Math.max(0, d - padRadius(a) - padRadius(b));
}

/**
 * 两个焊盘是否**物理重叠**（不是「离得近」，是真的压在一起）。
 *
 * 注意 `padDistance` 用 `Math.max(0, …)` 把重叠和刚好接触都归成 0，
 * 所以判定重叠不能看它返回 0，必须单独按矩形/圆相交算。
 *
 * 这个函数是为 DRC 的同封装检查准备的：实测有封装焊盘高 39.4mil
 * 而引脚 pitch 只有 37.4mil，相邻焊盘重叠 2mil —— 出厂即短路。
 */
export function padsOverlap(a: GeomPad, b: GeomPad): boolean {
  const ha = a.shape === 'RECT' ? a.w / 2 : padRadius(a);
  const hb = b.shape === 'RECT' ? b.w / 2 : padRadius(b);
  const va = a.shape === 'RECT' ? a.h / 2 : padRadius(a);
  const vb = b.shape === 'RECT' ? b.h / 2 : padRadius(b);
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  return dx < ha + hb && dy < va + vb;
}

/** 点到线段的距离 */
export function pointSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 焊盘到线段的最短距离（减去线宽与焊盘半径） */
/**
 * 走线到焊盘的最小间距（边到边，mil）。
 *
 * **RECT 焊盘用「矩形 vs 线段」精确算法，不用外接圆。**
 *
 * 之前是 `点(焊盘中心)到线段距离 − padRadius − 线半宽`，而 padRadius 取**外接圆**半径。
 * Type-C 这类细长焊盘（约 12×79mil）外接圆半径 40mil、实际半宽只有 6mil，
 * 于是中心 40mil 内的任何走线都被算成「间距 0」——实测一块用官方引擎
 * 6mil 规则布好的板，被报 7 处 DRC_PAD_TRACE 间距 0.000mm，
 * 逐个核对：要么线根本不在焊盘附近，要么是同网络走线接到自己焊盘上（正常连接）。
 *
 * 算法：把线段按半宽膨胀成「胶囊」，求它与焊盘 AABB 的最近距离。
 *   1. 线段与矩形相交 → 0
 *   2. 否则取「矩形四条边 到 线段」的最小值（线段-线段距离），再减去线半宽
 * 两个端点落在矩形内的情形被第 1 步覆盖。
 */
export function padLineDistance(p: GeomPad, l: GeomLine): number {
  const isRect = p.shape !== 'ELLIPSE';
  if (!isRect) {
    const d = pointSegmentDistance(p.x, p.y, l.x1, l.y1, l.x2, l.y2);
    return Math.max(0, d - padRadius(p) - l.width / 2);
  }
  const hw = p.w / 2;
  const hh = p.h / 2;
  const minX = p.x - hw, maxX = p.x + hw;
  const minY = p.y - hh, maxY = p.y + hh;
  // 1) 线段穿过矩形（含端点在内）→ 间距 0
  if (segIntersectsRect(l.x1, l.y1, l.x2, l.y2, minX, minY, maxX, maxY)) return 0;
  // 2) 矩形四边 与 线段 的最小距离
  const corners: Array<[number, number, number, number]> = [
    [minX, minY, maxX, minY],
    [maxX, minY, maxX, maxY],
    [maxX, maxY, minX, maxY],
    [minX, maxY, minX, minY],
  ];
  let best = Infinity;
  for (const [ax, ay, bx, by] of corners) {
    best = Math.min(best, segSegDistance(ax, ay, bx, by, l.x1, l.y1, l.x2, l.y2));
  }
  return Math.max(0, best - l.width / 2);
}

/** 线段是否与轴对齐矩形相交（Liang–Barsky） */
function segIntersectsRect(
  x1: number, y1: number, x2: number, y2: number,
  minX: number, minY: number, maxX: number, maxY: number,
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const clip = (pp: number, q: number): boolean => {
    if (Math.abs(pp) < 1e-12) return q >= 0;
    const r = q / pp;
    if (pp < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, x1 - minX) && clip(dx, maxX - x1) && clip(-dy, y1 - minY) && clip(dy, maxY - y1) && t0 <= t1;
}

/** 两条线段的最短距离（相交则为 0） */
function segSegDistance(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number,
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    pointSegmentDistance(ax1, ay1, bx1, by1, bx2, by2),
    pointSegmentDistance(ax2, ay2, bx1, by1, bx2, by2),
    pointSegmentDistance(bx1, by1, ax1, ay1, ax2, ay2),
    pointSegmentDistance(bx2, by2, ax1, ay1, ax2, ay2),
  );
}

/** 线段到线段的最短距离（保守：取四个端点到对方线段的最小值） */
/** 两线段是否相交（含共线重叠）。用于 DRC 正确识别「走线交叉」。 */
export function segmentsIntersect(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number): number =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const d1 = cross(bx1, by1, bx2, by2, ax1, ay1);
  const d2 = cross(bx1, by1, bx2, by2, ax2, ay2);
  const d3 = cross(ax1, ay1, ax2, ay2, bx1, by1);
  const d4 = cross(ax1, ay1, ax2, ay2, bx2, by2);

  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  // 共线情形：端点落在对方线段上
  const onSeg = (ox: number, oy: number, px: number, py: number, qx: number, qy: number): boolean =>
    Math.min(px, qx) - 1e-6 <= ox && ox <= Math.max(px, qx) + 1e-6 &&
    Math.min(py, qy) - 1e-6 <= oy && oy <= Math.max(py, qy) + 1e-6;
  if (Math.abs(d1) < 1e-9 && onSeg(ax1, ay1, bx1, by1, bx2, by2)) return true;
  if (Math.abs(d2) < 1e-9 && onSeg(ax2, ay2, bx1, by1, bx2, by2)) return true;
  if (Math.abs(d3) < 1e-9 && onSeg(bx1, by1, ax1, ay1, ax2, ay2)) return true;
  if (Math.abs(d4) < 1e-9 && onSeg(bx2, by2, ax1, ay1, ax2, ay2)) return true;
  return false;
}

/**
 * 两条走线之间的距离（边到边，mil）。
 *
 * **之前只算「端点→对方线段」的最近距离，交叉的线段测不出来**：
 * 两条对角线交叉时，四个端点离对方都很远，算出几十 mil，
 * 但真实间距是 0。所以 DRC 会漏报交叉、却对"共线重叠"报 0.000mm，
 * 症状是「一排 0.000mm」看不出来源。
 *
 * 现在先做相交判定，相交直接返回 0。
 */
export function lineLineDistance(a: GeomLine, b: GeomLine): number {
  if (segmentsIntersect(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2)) return 0;
  const d = Math.min(
    pointSegmentDistance(a.x1, a.y1, b.x1, b.y1, b.x2, b.y2),
    pointSegmentDistance(a.x2, a.y2, b.x1, b.y1, b.x2, b.y2),
    pointSegmentDistance(b.x1, b.y1, a.x1, a.y1, a.x2, a.y2),
    pointSegmentDistance(b.x2, b.y2, a.x1, a.y1, a.x2, a.y2),
  );
  return Math.max(0, d - a.width / 2 - b.width / 2);
}

/** 焊盘到板框边界的最短距离（内部为正，越界为负） */
export function padBoardEdgeDistance(p: GeomPad, b: GeomBoard): number {
  const { minX, minY, maxX, maxY } = b.bbox;
  const inside =
    p.x >= minX - 1e-6 && p.x <= maxX + 1e-6 && p.y >= minY - 1e-6 && p.y <= maxY + 1e-6;

  if (!inside) {
    // 越界：返回负的距离（越界越多越负），调用方据此区分 error 与 warning
    const outX = p.x < minX ? minX - p.x : p.x > maxX ? p.x - maxX : 0;
    const outY = p.y < minY ? minY - p.y : p.y > maxY ? p.y - maxY : 0;
    return -Math.max(outX, outY);
  }

  const edge = Math.min(p.x - minX, maxX - p.x, p.y - minY, maxY - p.y);
  return Math.max(0, edge - padRadius(p));
}
