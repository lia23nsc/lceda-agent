/**
 * EasyEDA 标准格式封装 → eprj3 FOOTPRINT 文档。
 *
 * 三处必须小心的地方（都是被校验器抓出来的）：
 *  1. **单位族不同**：标准格式是 0.01 inch，eprj3 的 FOOTPRINT/PAD 是 **mil**，所有几何量 ×10。
 *  2. **坐标是画布绝对坐标**：必须减去封装原点，否则焊盘会被摆到几千 mil 之外。
 *  3. **图元类型受限**：`CIRCLE` 不属于 FOOTPRINT 文档（只允许 SCH_PAGE/SYMBOL/SIMULATION），
 *     定位孔/Mark 点只能用 POLY 表达；未声明的自定义层也必须跳过或先补 LAYER 行。
 */

import type { DocWriter } from '../eprj3/doc.ts';
import { stableId } from '../eprj3/ids.ts';
import type { ShapeCircle, ShapePad, ShapePoly, ShapeTrack } from './parser.ts';

/** 0.01 inch → mil */
function toMil(v: number): number {
  return Math.round(v * 10 * 1e4) / 1e4;
}

/** EasyEDA 层号 → eprj3 layerId（仅覆盖已确认的标准层，其余不猜） */
const LAYER_MAP: Record<number, number> = {
  1: 1, // 顶层铜
  2: 2, // 底层铜
  3: 3, // 顶层丝印
  4: 4, // 底层丝印
  5: 5, // 顶层阻焊
  6: 6, // 底层阻焊
  7: 7, // 顶层锡膏
  8: 8, // 底层锡膏
  10: 10, // 板框
  11: 11, // 多层
  12: 11, // 标准格式里 12 亦指多层
  13: 13, // 顶层装配
  14: 14, // 底层装配
};

export type FootprintSource = {
  /** 库内唯一键（建议 C 码） */
  key: string;
  title: string;
  description?: string;
  /**
   * 封装画布原点（EasyEDA 标准格式的坐标是画布绝对坐标）。
   * 通常取 footprint BBox 的中心。不传会退化为 (0,0)，焊盘位置会错。
   */
  origin: { x: number; y: number };
  pads: ShapePad[];
  polys: ShapePoly[];
  tracks: ShapeTrack[];
  circles: ShapeCircle[];
};

/**
 * 焊盘宽高纠正：同一封装内相邻焊盘若在某个轴上重叠，就把那根轴上的尺寸压到
 * 不超过引脚间距的 92%。
 *
 * **为什么必须在生成期做**：实测某个 SOT-23-5 封装（pitch 0.95mm = 37.4mil）
 * 的焊盘是 width 23.6 / height 39.4 —— 高度 1.0mm **比引脚间距还大**，
 * 相邻焊盘沿 Y 物理重叠 2mil，GND 和 VBUS 直接粘住。
 * 后果是一整条灾难链：焊盘粘连 → 飞线混乱（GND 的飞线端点落到 VBUS 焊盘上）
 * → 自动布线打过孔就短路 → 板子出厂即废。
 *
 * 只在 PCB 上事后修（`eda_pcb_fix_pads`）治不了根：换一块新板又重叠。
 * 所以在**生成 .eprj3 这一刻**就把尺寸压到物理可行的范围。
 *
 * 策略：
 *   1. 找出中心距最小（最挤）的那一对焊盘，以它作为「间距」基准
 *   2. 若某轴上的焊盘尺寸超过间距的 92%，压到 92%
 *   3. 返回调整记录，让上层能如实报出来
 */
export function normalizePadSize(
  pads: Array<{ num: string; x: number; y: number; w: number; h: number }>,
): {
  pads: Array<{ num: string; x: number; y: number; w: number; h: number }>;
  adjustments: Array<{ axis: 'w' | 'h'; from: number; to: number; pitch: number }>;
} {
  const adjustments: Array<{ axis: 'w' | 'h'; from: number; to: number; pitch: number }> = [];
  if (pads.length < 2) return { pads, adjustments };

  // 找每个轴上最小的中心距（那就是该轴的引脚间距）
  let minDx = Infinity;
  let minDy = Infinity;
  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      const dx = Math.abs(pads[i]!.x - pads[j]!.x);
      const dy = Math.abs(pads[i]!.y - pads[j]!.y);
      // 只统计「另一轴几乎对齐」的情况——那才是真正的相邻引脚
      if (dx > 0.01 && dy < 1) minDx = Math.min(minDx, dx);
      if (dy > 0.01 && dx < 1) minDy = Math.min(minDy, dy);
    }
  }

  const LIMIT = 0.92; // 留 8% 间隙，避免印刷/蚀刻公差粘在一起
  const maxW = Number.isFinite(minDx) ? minDx * LIMIT : Infinity;
  const maxH = Number.isFinite(minDy) ? minDy * LIMIT : Infinity;

  const out = pads.map((p) => {
    let { w, h } = p;
    if (w > maxW) {
      adjustments.push({ axis: 'w', from: w, to: Number(maxW.toFixed(2)), pitch: minDx });
      w = maxW;
    }
    if (h > maxH) {
      adjustments.push({ axis: 'h', from: h, to: Number(maxH.toFixed(2)), pitch: minDy });
      h = maxH;
    }
    return { ...p, w, h };
  });

  return { pads: out, adjustments };
}

export type EmittedFootprintInfo = {
  padCount: number;
  /** 焊盘号 → 焊盘中心（mil，相对封装原点） */
  padCenters: Map<string, { x: number; y: number; width: number; height: number }>;
  skipped: string[];
  /** 为了不重叠而被压小的焊盘尺寸（生成期自检结果） */
  padAdjustments?: Array<{ axis: 'w' | 'h'; from: number; to: number; pitch: number }>;
};

/** EasyEDA 焊盘形状 → eprj3 padType */
function padTypeOf(shape: string): 'ELLIPSE' | 'RECT' {
  const s = shape.toUpperCase();
  if (s === 'RECT' || s === 'RECTANGLE') return 'RECT';
  return 'ELLIPSE';
}

export function emitFootprintFromShape(
  doc: DocWriter,
  src: FootprintSource,
  projectId: string,
): EmittedFootprintInfo {
  const skipped: string[] = [];

  /** 画布绝对坐标 → 相对封装原点的 mil */
  const toLocalMil = (v: number, axis: 'x' | 'y'): number =>
    toMil(v - (axis === 'x' ? src.origin.x : src.origin.y));

  doc.meta({
    title: src.title,
    description: src.description ?? '',
    tags: [],
    source: '',
  });

  doc.canvas({
    originX: 0,
    originY: 0,
    unit: 'mm',
    gridXSize: 10,
    gridYSize: 10,
    snapXSize: 1,
    snapYSize: 1,
    altSnapXSize: 0.1,
    altSnapYSize: 0.1,
    gridType: 'NONE',
    multiGridType: 'NONE',
    multiGridRatio: 10,
    highlightValue: 0.5,
    layerBrightness: 'NORMAL',
  });

  let z = 1;
  const padCenters: EmittedFootprintInfo['padCenters'] = new Map();

  // ---- 焊盘 ----
  //
  // **先做尺寸归一化再落盘。** 源封装的焊盘宽度/高度常常和引脚排列方向不匹配
  // （实测 SOT-23-5：pitch 37.4mil，焊盘 height 39.4mil → 沿 Y 重叠 2mil）。
  // 在这里压到「不超过间距 92%」，比事后在 PCB 上修要根本得多。
  const normalized = normalizePadSize(
    src.pads.map((pad, i) => ({
      num: pad.number || String(i + 1),
      x: toLocalMil(pad.cx, 'x'),
      y: toLocalMil(pad.cy, 'y'),
      w: toMil(pad.width),
      h: toMil(pad.height),
    })),
  );
  const padAdjustments = normalized.adjustments;

  for (const [i, pad] of src.pads.entries()) {
    const layerId = LAYER_MAP[pad.layer] ?? 1;
    const num = pad.number || String(i + 1);
    // 用归一化后的尺寸（按焊盘号取，顺序和 src.pads 一致）
    const fixed = normalized.pads[i]!;
    const w = fixed.w;
    const h = fixed.h;
    const cx = fixed.x;
    const cy = fixed.y;

    doc.atom('PAD', stableId(`pad/${src.key}/${num}`), {
      partitionId: '',
      groupId: '0',
      netName: '',
      layerId,
      num,
      centerX: cx,
      centerY: cy,
      padAngle: pad.rotation,
      hole: { holeType: 'ROUND', width: 0, height: 0 },
      defaultPad: { padType: padTypeOf(pad.shape), width: w, height: h },
      specialPad: [],
      padOffsetX: 0,
      padOffsetY: 0,
      relativeAngle: 0,
      plated: pad.plated,
      padType: 'NORMAL',
      topSolderExpansion: null,
      bottomSolderExpansion: null,
      topPasteExpansion: null,
      bottomPasteExpansion: null,
      connectMode: null,
      spokeSpace: null,
      spokeWidth: null,
      spokeAngle: null,
      padLen: 0,
      locked: false,
      zIndex: z++,
    });

    padCenters.set(num, { x: cx, y: cy, width: w, height: h });
  }

  // ---- 丝印 / 阻焊多边形 ----
  for (const [i, poly] of src.polys.entries()) {
    if (poly.points.length < 3) {
      skipped.push(`SOLIDREGION 点数不足（${poly.points.length}）`);
      continue;
    }
    const mapped = LAYER_MAP[poly.layer];
    if (mapped === undefined) {
      skipped.push(`SOLIDREGION 位于未映射层 ${poly.layer}`);
      continue;
    }
    const path: Array<[string, number, number]> = poly.points.map((p) => [
      'L',
      toLocalMil(p.x, 'x'),
      toLocalMil(p.y, 'y'),
    ]);
    doc.atom('POLY', stableId(`poly/${src.key}/${i}`), {
      partitionId: '',
      groupId: '0',
      netName: '',
      layerId: mapped,
      width: 0,
      path,
      polyType: poly.regionType === 'cutout' ? 'CUTOUT' : 'SOLID',
      locked: false,
      zIndex: z++,
    });
  }

  // ---- 走线 ----
  for (const [i, tr] of src.tracks.entries()) {
    if (tr.points.length < 2) {
      skipped.push(`TRACK 点数不足（${tr.points.length}）`);
      continue;
    }
    const mapped = LAYER_MAP[tr.layer];
    if (mapped === undefined) {
      skipped.push(`TRACK 位于未映射层 ${tr.layer}`);
      continue;
    }
    for (let k = 0; k + 1 < tr.points.length; k++) {
      const a = tr.points[k]!;
      const b = tr.points[k + 1]!;
      doc.atom('LINE', stableId(`line/${src.key}/${i}/${k}`), {
        partitionId: '',
        groupId: '0',
        netName: '',
        layerId: mapped,
        startX: toLocalMil(a.x, 'x'),
        startY: toLocalMil(a.y, 'y'),
        endX: toLocalMil(b.x, 'x'),
        endY: toLocalMil(b.y, 'y'),
        width: toMil(tr.width),
        locked: false,
        zIndex: z++,
      });
    }
  }

  // ---- 圆：不属于 FOOTPRINT 文档类型，明确跳过而不是产出非法图元 ----
  if (src.circles.length > 0) {
    skipped.push(
      `CIRCLE ×${src.circles.length}：不属于 FOOTPRINT 文档类型（仅 SCH_PAGE/SYMBOL/SIMULATION），定位孔与 Mark 点需改用 POLY 表达`,
    );
  }

  const partId = stableId(`fp/${projectId}/${src.key}`);
  doc.atom('PARTITION', partId, { name: src.title, fileUuid: doc.uuid, path: '' });

  return { padCount: src.pads.length, padCenters, skipped, padAdjustments };
}
