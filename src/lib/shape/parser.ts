/**
 * EasyEDA 标准格式（symbol/footprint 的矢量行）解析器。
 *
 * 这些行来自嘉立创官方库接口：
 *   GET https://easyeda.com/api/products/{C码}/components
 *   → result.dataStr.shape                   符号
 *   → result.packageDetail.dataStr.shape     封装
 *
 * 单位：符号与封装均为 **0.01 inch**（实测 LQFP-48 焊盘 1.063 → 0.27mm、5.9055 → 1.50mm）。
 * 注意这与 eprj3 的 PCB/FOOTPRINT 族（mil）不同，转换时需要 ×10。
 *
 * 只解析我们用得到的类型；未知类型保留原文并告警，不静默丢弃。
 */

export type ShapeWarning = { line: string; reason: string };

// ---------------------------------------------------------------------------
// 符号
// ---------------------------------------------------------------------------

/** 引脚电气类型（EasyEDA 标准格式的数字编码） */
export const PIN_ELECTRIC_TYPES = [
  'UNDEFINED',
  'INPUT',
  'OUTPUT',
  'BIDIRECTIONAL',
  'POWER',
  'GROUND',
  'OPEN_COLLECTOR',
  'OPEN_EMITTER',
  'PASSIVE',
  'HIZ',
] as const;
export type PinElectricType = (typeof PIN_ELECTRIC_TYPES)[number];

export type ShapeRect = {
  kind: 'rect';
  x: number;
  y: number;
  width: number;
  height: number;
  strokeColor: string;
  strokeWidth: number;
  fillColor: string | null;
};

export type ShapeEllipse = {
  kind: 'ellipse';
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  strokeColor: string;
  strokeWidth: number;
  fillColor: string | null;
};

export type ShapePin = {
  kind: 'pin';
  /** 连接点（外端）坐标 */
  x: number;
  y: number;
  /** 文件里的旋转角（EasyEDA 标准格式） */
  rotation: number;
  /** 引脚图形长度（由路径推断，0 表示未推断出） */
  length: number;
  number: string;
  name: string;
  electricType: PinElectricType;
  /** 编号文本位置 */
  numberPos?: { x: number; y: number };
  /** 名称文本位置 */
  namePos?: { x: number; y: number };
};

export type ShapePoly = {
  kind: 'poly';
  layer: number;
  points: Array<{ x: number; y: number }>;
  fillType: string;
  /** SOLIDREGION 的 cutout/solid */
  regionType?: string;
};

export type ShapeCircle = {
  kind: 'circle';
  cx: number;
  cy: number;
  r: number;
  strokeWidth: number;
  layer: number;
};

export type ShapeTrack = {
  kind: 'track';
  width: number;
  layer: number;
  points: Array<{ x: number; y: number }>;
};

export type ShapePad = {
  kind: 'pad';
  shape: string;
  cx: number;
  cy: number;
  width: number;
  height: number;
  layer: number;
  number: string;
  /** 洞（通孔焊盘）与焊盘的差异由 holeRadius 表达；标准格式里 OVAL/RECT 多数是 SMD */
  plated: boolean;
  rotation: number;
};

export type Shaped =
  | ShapeRect
  | ShapeEllipse
  | ShapePin
  | ShapePoly
  | ShapeCircle
  | ShapeTrack
  | ShapePad;

function num(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 解析 `M x y L x y L … Z` 形式的路径为点列 */
export function parsePathPoints(path: string): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  const re = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path))) pts.push({ x: Number(m[1]), y: Number(m[2]) });
  return pts;
}

/**
 * 解析一条符号 shape 行。
 * 返回 null 表示该类型当前不处理（会计入 warning，不静默吞掉）。
 */
export function parseSymbolLine(line: string, warnings: ShapeWarning[]): Shaped | null {
  const t = line.split('~')[0];

  if (t === 'R') {
    // R~x~y~?~?~width~height~strokeColor~strokeWidth~fillStyle~fillColor~id~…
    const f = line.split('~');
    return {
      kind: 'rect',
      x: num(f[1]),
      y: num(f[2]),
      width: num(f[5]),
      height: num(f[6]),
      strokeColor: f[7] ?? '',
      strokeWidth: num(f[8]),
      fillColor: f[10] && f[10] !== 'none' ? f[10] : null,
    };
  }

  if (t === 'E') {
    // E~cx~cy~rx~ry~strokeColor~strokeWidth~?~fillColor~id~…
    const f = line.split('~');
    return {
      kind: 'ellipse',
      cx: num(f[1]),
      cy: num(f[2]),
      rx: num(f[3]),
      ry: num(f[4]),
      strokeColor: f[5] ?? '',
      strokeWidth: num(f[6]),
      fillColor: f[8] && f[8] !== 'none' ? f[8] : null,
    };
  }

  if (t === 'P') {
    const seg = line.split('^^');
    const head = (seg[0] ?? '').split('~');
    const pinNumber = head[3] ?? '';
    const x = num(head[4]);
    const y = num(head[5]);
    const rotation = num(head[6]);

    // 引脚名称在含 ~start~ 的段，编号在含 ~end~ 的段（顺序可能互换）
    let name = '';
    let namePos: { x: number; y: number } | undefined;
    let numberPos: { x: number; y: number } | undefined;
    for (const s of seg.slice(1)) {
      const f = s.split('~');
      if (s.includes('~start~')) {
        name = f[4] ?? '';
        namePos = { x: num(f[1]), y: num(f[2]) };
      } else if (s.includes('~end~')) {
        numberPos = { x: num(f[1]), y: num(f[2]) };
      }
    }

    // 引脚长度：路径形如 M315,185h10（水平 10）
    let length = 0;
    const pathSeg = seg.find((s) => /^M-?\d/.test(s));
    if (pathSeg) {
      const h = /h(-?\d+(?:\.\d+)?)/.exec(pathSeg);
      const v = /v(-?\d+(?:\.\d+)?)/.exec(pathSeg);
      if (h) length = Math.abs(Number(h[1]));
      else if (v) length = Math.abs(Number(v[1]));
    }

    const etIdx = Number(head[2]);
    const electricType = PIN_ELECTRIC_TYPES[etIdx] ?? 'UNDEFINED';

    return {
      kind: 'pin',
      x,
      y,
      rotation,
      length,
      number: pinNumber,
      name,
      electricType,
      ...(numberPos ? { numberPos } : {}),
      ...(namePos ? { namePos } : {}),
    };
  }

  warnings.push({ line: line.slice(0, 120), reason: `未处理的符号图元类型：${t}` });
  return null;
}

/**
 * 解析一条封装 shape 行。
 */
export function parseFootprintLine(line: string, warnings: ShapeWarning[]): Shaped | null {
  const t = line.split('~')[0];

  if (t === 'PAD') {
    // PAD~shape~cx~cy~w~h~layer~~num~…
    const f = line.split('~');
    const shape = f[1] ?? 'RECT';
    return {
      kind: 'pad',
      shape,
      cx: num(f[2]),
      cy: num(f[3]),
      width: num(f[4]),
      height: num(f[5]),
      layer: num(f[6]),
      number: f[8] ?? '',
      // 标准格式里 SMD 焊盘 layer 为 1/2；通孔会在后续段带 hole 信息，这里保守判为 SMD
      plated: false,
      rotation: 0,
    };
  }

  if (t === 'CIRCLE') {
    // CIRCLE~cx~cy~r~width~layer~id~0~~
    const f = line.split('~');
    return {
      kind: 'circle',
      cx: num(f[1]),
      cy: num(f[2]),
      r: num(f[3]),
      strokeWidth: num(f[4]),
      layer: num(f[5]),
    };
  }

  if (t === 'TRACK') {
    // TRACK~width~layer~~x1 y1 x2 y2 …~id~0
    const f = line.split('~');
    const nums = (f[4] ?? '').trim().split(/\s+/).map(Number);
    const points: Array<{ x: number; y: number }> = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) {
        points.push({ x: nums[i]!, y: nums[i + 1]! });
      }
    }
    return { kind: 'track', width: num(f[1]), layer: num(f[2]), points };
  }

  if (t === 'SOLIDREGION') {
    // SOLIDREGION~layer~~path~type~id…
    const f = line.split('~');
    return {
      kind: 'poly',
      layer: num(f[1]),
      points: parsePathPoints(f[3] ?? ''),
      fillType: 'solid',
      regionType: f[4] ?? 'solid',
    };
  }

  if (t === 'ARC') {
    warnings.push({ line: line.slice(0, 120), reason: 'ARC 暂未转换（不影响焊盘与引脚）' });
    return null;
  }

  if (t === 'SVGNODE') {
    warnings.push({ line: line.slice(0, 120), reason: 'SVGNODE（3D 预览）跳过' });
    return null;
  }

  warnings.push({ line: line.slice(0, 120), reason: `未处理的封装图元类型：${t}` });
  return null;
}

/** 批量解析符号 */
export function parseSymbolShape(shape: string[]): { items: Shaped[]; warnings: ShapeWarning[] } {
  const warnings: ShapeWarning[] = [];
  const items: Shaped[] = [];
  for (const line of shape) {
    if (!line || !line.trim()) continue;
    const parsed = parseSymbolLine(line, warnings);
    if (parsed) items.push(parsed);
  }
  return { items, warnings };
}

/** 批量解析封装 */
export function parseFootprintShape(shape: string[]): { items: Shaped[]; warnings: ShapeWarning[] } {
  const warnings: ShapeWarning[] = [];
  const items: Shaped[] = [];
  for (const line of shape) {
    if (!line || !line.trim()) continue;
    const parsed = parseFootprintLine(line, warnings);
    if (parsed) items.push(parsed);
  }
  return { items, warnings };
}
