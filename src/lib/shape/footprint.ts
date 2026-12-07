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

export type EmittedFootprintInfo = {
  padCount: number;
  /** 焊盘号 → 焊盘中心（mil，相对封装原点） */
  padCenters: Map<string, { x: number; y: number; width: number; height: number }>;
  skipped: string[];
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
  for (const [i, pad] of src.pads.entries()) {
    const layerId = LAYER_MAP[pad.layer] ?? 1;
    const w = toMil(pad.width);
    const h = toMil(pad.height);
    const cx = toLocalMil(pad.cx, 'x');
    const cy = toLocalMil(pad.cy, 'y');
    const num = pad.number || String(i + 1);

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

  return { padCount: src.pads.length, padCenters, skipped };
}
