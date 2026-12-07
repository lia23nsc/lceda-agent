/**
 * 单位换算：Design IR 内部统一使用 mm。
 *
 * ⚠️ 重要纠正（来自研究证据 research/01-format-object-model.md）：
 *   eprj3 的坐标单位【不是全局统一】的 0.01 inch：
 *   - 原理图族（SCH_PAGE / SYMBOL / SIMULATION）：0.01 inch（1 unit = 0.254 mm）
 *   - PCB / FOOTPRINT 族：mil（1 unit = 0.0254 mm），V3→V4 改的
 *   此外还有「写盘 ×10 / 读盘 ÷10」的字段（如 canvas.gridXSize），
 *   以及原样搬运的内部单位字段（X_NET.length，1 单位 = 10 mil）。
 *   本文件按「文档族」区分换算，禁止任何调用点自行乘除。
 */

/** 原理图族：1 unit = 0.01 inch = 0.254 mm */
export const SCH_UNIT_MM = 0.254;

/** PCB / FOOTPRINT 族：1 unit = 1 mil = 0.0254 mm */
export const PCB_UNIT_MM = 0.0254;

/** 文档族 */
export type UnitFamily = 'SCH' | 'PCB';

export function unitMm(family: UnitFamily): number {
  return family === 'PCB' ? PCB_UNIT_MM : SCH_UNIT_MM;
}

/** mm -> 该文档族的 unit */
export function mmToUnit(mm: number, family: UnitFamily = 'SCH'): number {
  return mm / unitMm(family);
}

/** 该文档族的 unit -> mm */
export function unitToMm(unit: number, family: UnitFamily = 'SCH'): number {
  return unit * unitMm(family);
}

/** mm -> unit 并对齐到给定栅格（gridMm，0 表示不对齐） */
export function mmToUnitSnap(mm: number, gridMm = 0, family: UnitFamily = 'SCH'): number {
  const raw = mmToUnit(mm, family);
  if (gridMm <= 0) return raw;
  const gridUnit = gridMm / unitMm(family);
  return Math.round(raw / gridUnit) * gridUnit;
}

/** 数值守卫：所有进入 emitter 的几何值都必须是有限数 */
export function assertFinite(name: string, v: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`几何值 ${name} 必须是有限数，实际为 ${String(v)}`);
  }
  return v;
}
