/**
 * 原理图走线是否「穿过器件本体」。
 *
 * **为什么需要**：现有布局是「一条水平主干 + 若干下垂竖线」，
 * 主干取在引脚最密集的那个 y。如果画布上器件摆得密，
 * 这条主干会**直接横穿别的器件符号**——图上看起来线从 IC 中间穿过去，
 * 既是错图，也容易在导出 PDF 后被人误读成连接关系。
 *
 * `auditLayout` 原来只查「标签重复 / 标签重叠 / 主干过长」，
 * 完全没看走线和器件本体的关系。
 *
 * 判定关键：**「穿过」≠「接触」**。走线的端点必然落在器件引脚上（就在器件边上），
 * 那是正常的。只有「两端都在器件外、线段却与本体相交」才算穿过。
 */

export type Box = { minX: number; maxX: number; minY: number; maxY: number };
export type Obstacle = Box & { designator: string };
export type Seg = [[number, number], [number, number]];

/** 点是否严格在矩形内部（边界不算） */
function insideStrict(x: number, y: number, b: Box, eps = 0.5): boolean {
  return x > b.minX + eps && x < b.maxX - eps && y > b.minY + eps && y < b.maxY - eps;
}

/** 线段与矩形的边界是否相交（Liang-Barsky 裁剪） */
function segHitsRect(a: Seg, b: Box): boolean {
  const [[x1, y1], [x2, y2]] = a;
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0; // 平行
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (!clip(-dx, x1 - b.minX)) return false;
  if (!clip(dx, b.maxX - x1)) return false;
  if (!clip(-dy, y1 - b.minY)) return false;
  if (!clip(dy, b.maxY - y1)) return false;
  return t0 <= t1;
}

/**
 * 这条线段是否「穿过」器件本体。
 *
 * 判据：两个端点都在本体之外，且线段与**收缩后的矩形**相交。
 *
 * **为什么要收缩**：走线端点必然落在器件引脚上，而引脚就在本体边界。
 * 用原矩形判定时，一条「从边界往外拉」的正常引线会被算成穿过
 * （实测：`[[100,150],[50,150]]` 起点在左边框上，被误判为横穿）。
 * 收缩 eps 后，只有真正**进入内部**才算。
 */
export function crossesBody(seg: Seg, box: Box, eps = 0.5): boolean {
  const [[x1, y1], [x2, y2]] = seg;
  if (insideStrict(x1, y1, box, eps) || insideStrict(x2, y2, box, eps)) return false;
  const shrunk: Box = {
    minX: box.minX + eps,
    maxX: box.maxX - eps,
    minY: box.minY + eps,
    maxY: box.maxY - eps,
  };
  if (shrunk.maxX <= shrunk.minX || shrunk.maxY <= shrunk.minY) return false; // 太小，无内部
  return segHitsRect(seg, shrunk);
}

/** 线段是否「扎进」器件本体（端点在内） */
export function endsInsideBody(seg: Seg, box: Box, eps = 0.5): boolean {
  const [[x1, y1], [x2, y2]] = seg;
  return insideStrict(x1, y1, box, eps) || insideStrict(x2, y2, box, eps);
}

export type BodyViolation = {
  net: string;
  kind: 'trunk' | 'drop' | 'stub';
  designator: string;
  /** 穿过 = 两端都在外却相交；扎入 = 端点落进本体 */
  type: 'crosses' | 'ends-inside';
  seg: Seg;
  message: string;
};

/**
 * 检查所有网络的走线是否穿过/扎入给定器件包围盒。
 *
 * @param layouts    每个网络的布局（trunk / drops / stub）
 * @param obstacles  器件包围盒（通常取该器件所有引脚的 min/max）
 */
export function auditBodies(
  layouts: Array<{
    net: string;
    trunk: Seg | null;
    drops: Seg[];
    stub: Seg | null;
  }>,
  obstacles: Obstacle[],
): BodyViolation[] {
  const out: BodyViolation[] = [];
  for (const l of layouts) {
    const segs: Array<{ kind: 'trunk' | 'drop' | 'stub'; seg: Seg }> = [];
    if (l.trunk) segs.push({ kind: 'trunk', seg: l.trunk });
    for (const d of l.drops) segs.push({ kind: 'drop', seg: d });
    if (l.stub) segs.push({ kind: 'stub', seg: l.stub });

    for (const { kind, seg } of segs) {
      for (const ob of obstacles) {
        const cross = crossesBody(seg, ob);
        const inside = endsInsideBody(seg, ob);
        if (!cross && !inside) continue;
        out.push({
          net: l.net,
          kind,
          designator: ob.designator,
          type: cross ? 'crosses' : 'ends-inside',
          seg,
          message: cross
            ? `网络 ${l.net} 的${kind === 'trunk' ? '主干' : kind === 'drop' ? '下垂线' : '引出线'}**横穿** ${ob.designator} 本体`
            : `网络 ${l.net} 的${kind === 'trunk' ? '主干' : kind === 'drop' ? '下垂线' : '引出线'}**扎进** ${ob.designator} 本体`,
        });
      }
    }
  }
  return out;
}

/** 从一组引脚坐标推出器件包围盒（引脚都落在器件边缘，够用） */
export function boxFromPins(
  designator: string,
  pins: Array<{ x: number; y: number; side?: string }>,
  pad = 4,
): Obstacle | null {
  if (pins.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pins) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  // 同侧排针只向本体补厚，保留引脚所在的出线边界。方向遵循 outward（上为 +Y）。
  const first = pins[0].side?.toLowerCase();
  const side = pins.every(p => p.side?.toLowerCase() === first) ? first : undefined;
  const vertical = minX === maxX && minY < maxY;
  const horizontal = minY === maxY && minX < maxX;
  if (maxX - minX < 1) {
    if (!vertical || side !== 'left') minX -= pad;
    if (!vertical || side !== 'right') maxX += pad;
  }
  if (maxY - minY < 1) {
    if (!horizontal || side !== 'bottom') minY -= pad;
    if (!horizontal || side !== 'top') maxY += pad;
  }
  return { designator, minX, maxX, minY, maxY };
}
