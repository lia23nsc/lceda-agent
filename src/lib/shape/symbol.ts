/**
 * EasyEDA 标准格式符号 → eprj3 SYMBOL 文档。
 *
 * 约定：
 *  · 坐标归一化到符号 BBox 中心为 (0,0)；
 *  · 单位两边都是 0.01 inch，1:1 直通，不做换算；
 *  · eprj3 的 PIN.rotation = 模型角 + 180（写读两条腿都做，故作同样处理）；
 *  · 引脚名称/编号/类型放在伴随 ATTR 上（parentId 指回 PIN），这是 eprj3 的硬要求。
 */

import type { DocWriter } from '../eprj3/doc.ts';
import { stableId } from '../eprj3/ids.ts';
import type { ShapeEllipse, ShapePin, ShapeRect } from './parser.ts';

export type SymbolSource = {
  /** 库内唯一键，用于派生图元 id（建议用 C 码） */
  key: string;
  title: string;
  description?: string;
  bbox: { x: number; y: number; width: number; height: number };
  pins: ShapePin[];
  rects: ShapeRect[];
  ellipses: ShapeEllipse[];
};

export type EmittedSymbolInfo = {
  partId: string;
  pinCount: number;
  /** 引脚号 → 归一化后的连接点坐标（0.01inch） */
  anchors: Map<string, { x: number; y: number }>;
};

/** EasyEDA 引脚角（0=右,90=上,180=左,270=下）→ eprj3 文件值（模型角 + 180） */
function toFileRotation(ezRotation: number): number {
  return (Math.round(ezRotation) + 180) % 360;
}

export function emitSymbolFromShape(
  doc: DocWriter,
  src: SymbolSource,
  projectId: string,
): EmittedSymbolInfo {
  const cx = src.bbox.x + src.bbox.width / 2;
  const cy = src.bbox.y + src.bbox.height / 2;
  const nx = (v: number): number => Math.round((v - cx) * 1e4) / 1e4;
  const ny = (v: number): number => Math.round((cy - v) * 1e4) / 1e4; // EasyEDA 的 y 向下，翻成向上
  const nw = (v: number): number => Math.round(v * 1e4) / 1e4;

  const partId = stableId(`part/${projectId}/${src.key}`);

  doc.meta({
    title: src.title,
    description: src.description ?? '',
    tags: [],
    source: '',
    docType: 'SYMBOL',
  });
  doc.canvas({ originX: 0, originY: 0 });

  doc.atom('PART', partId, {
    BBOX: [-src.bbox.width / 2, -src.bbox.height / 2, src.bbox.width / 2, src.bbox.height / 2].map(
      (v) => Math.round(v * 1e4) / 1e4,
    ),
    title: `${src.title}.1`,
  });

  let z = 1;

  // 本体图形
  for (const [i, r] of src.rects.entries()) {
    const x1 = nx(r.x);
    const x2 = nx(r.x + r.width);
    const y1 = ny(r.y + r.height);
    const y2 = ny(r.y);
    doc.atom('RECT', stableId(`rect/${src.key}/${i}`), {
      locked: false,
      zIndex: z++,
      dotX1: x1,
      dotY1: y1,
      dotX2: x2,
      dotY2: y2,
      radiusX: 0,
      radiusY: 0,
      rotation: 0,
      strokeColor: r.strokeColor || null,
      strokeStyle: null,
      fillColor: r.fillColor,
      strokeWidth: r.strokeWidth || null,
      fillStyle: null,
    });
  }

  for (const [i, e] of src.ellipses.entries()) {
    doc.atom('ELLIPSE', stableId(`ellipse/${src.key}/${i}`), {
      locked: false,
      zIndex: z++,
      centerX: nx(e.cx),
      centerY: ny(e.cy),
      radiusX: nw(e.rx),
      radiusY: nw(e.ry),
      rotation: 0,
      strokeColor: e.strokeColor || null,
      strokeStyle: null,
      fillColor: e.fillColor,
      strokeWidth: e.strokeWidth || null,
      fillStyle: null,
    });
  }

  // 引脚 + 三个伴随 ATTR
  const anchors = new Map<string, { x: number; y: number }>();
  const attrBase = {
    keyVisible: true,
    valueVisible: true,
    rotation: 0,
    color: null,
    fillColor: null,
    fontFamily: null,
    fontSize: null,
    underline: false,
    italic: false,
    fontWeight: null,
    align: 'LEFT_BOTTOM',
  };

  for (const [i, pin] of src.pins.entries()) {
    const pinId = stableId(`pin/${src.key}/${pin.number}`);
    const px = nx(pin.x);
    const py = ny(pin.y);

    doc.atom('PIN', pinId, {
      locked: false,
      zIndex: z++,
      display: true,
      x: px,
      y: py,
      length: nw(pin.length || 10),
      rotation: toFileRotation(pin.rotation),
      color: null,
      pinShape: 'NONE',
    });

    const np = pin.namePos ? { x: nx(pin.namePos.x), y: ny(pin.namePos.y) } : { x: px, y: py };
    const nump = pin.numberPos ? { x: nx(pin.numberPos.x), y: ny(pin.numberPos.y) } : { x: px, y: py };

    doc.atom('ATTR', stableId(`attr/${pinId}/number`), {
      ...attrBase,
      parentId: pinId,
      key: 'Pin Number',
      value: pin.number,
      x: nump.x,
      y: nump.y,
      zIndex: z++,
    });
    doc.atom('ATTR', stableId(`attr/${pinId}/name`), {
      ...attrBase,
      parentId: pinId,
      key: 'Pin Name',
      value: pin.name,
      x: np.x,
      y: np.y,
      zIndex: z++,
    });
    doc.atom('ATTR', stableId(`attr/${pinId}/type`), {
      ...attrBase,
      parentId: pinId,
      key: 'Pin Type',
      value: pin.electricType,
      x: px,
      y: py,
      zIndex: z++,
    });

    anchors.set(pin.number, { x: px, y: py });
  }

  return { partId, pinCount: src.pins.length, anchors };
}
