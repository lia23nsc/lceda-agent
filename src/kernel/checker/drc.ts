/**
 * DRC（设计规则检查）。
 *
 * 只做几何上可判定的规则，且**跳过同封装内部**的间距——
 * 那是封装设计决定的合理间距，不能当成违规上报（否则每个 0.5mm pitch 的器件都会爆红）。
 */

import type { Diagnostic } from '../../lib/eprj3/validate.ts';
import {
  extractGeometry,
  mil2mm,
  padBoardEdgeDistance,
  padDistance,
  padLineDistance,
  lineLineDistance,
  type PcbGeometry,
} from './geometry.ts';

export type DrcRules = {
  /** 不同元件之间的最小间距（mm） */
  minClearanceMm: number;
  /** 铜到板边最小距离（mm） */
  minEdgeClearanceMm: number;
  /** 最小线宽（mm） */
  minTraceWidthMm: number;
  /** 最小走线间距（mm） */
  minTraceSpacingMm: number;
};

export const DEFAULT_DRC: DrcRules = {
  minClearanceMm: 0.15,
  minEdgeClearanceMm: 0.3,
  minTraceWidthMm: 0.1,
  minTraceSpacingMm: 0.15,
};

function d(code: string, sev: Diagnostic['severity'], msg: string, loc: Record<string, unknown>, evidence?: Record<string, unknown>, fixHint?: string): Diagnostic {
  return {
    code,
    severity: sev,
    ruleId: 'kernel/drc',
    message: msg,
    loc,
    ...(evidence ? { evidence } : {}),
    ...(fixHint ? { fixHint } : {}),
  };
}

/** 从焊盘 num 推所属元件（约定：`REFDES.PADNUM`） */
function ownerOf(num: string): string {
  const i = num.lastIndexOf('.');
  return i > 0 ? num.slice(0, i) : num;
}

export function runDrc(text: string, rules: Partial<DrcRules> = {}): { diagnostics: Diagnostic[]; geometry: PcbGeometry } {
  return runDrcOnGeometry(extractGeometry(text), rules);
}

/**
 * 直接对几何模型跑 DRC。
 *
 * 拆出这个入口的原因：A 路径（编辑器 CLI）拿不到 eprj3 文本，
 * 但能从 `pcb_Primitive*` 实时读出焊盘/走线/板框，组装成同样的 `PcbGeometry`。
 * 检查逻辑本来就只在几何上做，所以复用而不重写。
 */
export function runDrcOnGeometry(geom: PcbGeometry, rules: Partial<DrcRules> = {}): {
  diagnostics: Diagnostic[];
  geometry: PcbGeometry;
} {
  const r = { ...DEFAULT_DRC, ...rules };
  const out: Diagnostic[] = [];

  const clr = r.minClearanceMm / 0.0254; // mm → mil
  const edge = r.minEdgeClearanceMm / 0.0254;
  const minW = r.minTraceWidthMm / 0.0254;
  const minSp = r.minTraceSpacingMm / 0.0254;

  // 1) 焊盘间距（跳过同元件、跳过同网络）
  const pads = geom.pads;
  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      const a = pads[i]!;
      const b = pads[j]!;
      if (a.layerId !== b.layerId) continue;
      if (ownerOf(a.num) === ownerOf(b.num)) continue; // 同封装内部
      if (a.netName && a.netName === b.netName) continue; // 同网络
      const dist = padDistance(a, b);
      if (dist < clr) {
        out.push(
          d(
            'DRC_CLEARANCE',
            'error',
            `焊盘 ${a.num} 与 ${b.num} 间距 ${mil2mm(dist).toFixed(3)}mm < ${r.minClearanceMm}mm`,
            { refdes: ownerOf(a.num), x: mil2mm(a.x), y: mil2mm(a.y), layer: String(a.layerId) },
            { actualMm: Number(mil2mm(dist).toFixed(3)), requiredMm: r.minClearanceMm, other: b.num },
            '移动器件或缩窄焊盘',
          ),
        );
      }
    }
  }

  // 2) 焊盘到板边
  if (geom.board) {
    for (const p of geom.pads) {
      const dist = padBoardEdgeDistance(p, geom.board);
      if (dist < edge) {
        out.push(
          d(
            'DRC_BOARD_EDGE',
            dist < 0 ? 'error' : 'warning',
            dist < 0
              ? `焊盘 ${p.num} 超出板框`
              : `焊盘 ${p.num} 距板边 ${mil2mm(dist).toFixed(3)}mm < ${r.minEdgeClearanceMm}mm`,
            { refdes: ownerOf(p.num), x: mil2mm(p.x), y: mil2mm(p.y) },
            { actualMm: Number(mil2mm(dist).toFixed(3)), requiredMm: r.minEdgeClearanceMm },
            '把器件往里挪',
          ),
        );
      }
    }
  }

  // 3) 走线线宽
  for (const [i, l] of geom.lines.entries()) {
    if (l.width > 0 && l.width < minW) {
      out.push(
        d(
          'DRC_LINE_WIDTH',
          'error',
          `第 ${i + 1} 段走线宽度 ${mil2mm(l.width).toFixed(3)}mm < ${r.minTraceWidthMm}mm`,
          { net: l.netName, layer: String(l.layerId) },
          { actualMm: Number(mil2mm(l.width).toFixed(3)), requiredMm: r.minTraceWidthMm },
        ),
      );
    }
  }

  // 4) 走线间距 / 走线与焊盘
  for (let i = 0; i < geom.lines.length; i++) {
    for (let j = i + 1; j < geom.lines.length; j++) {
      const a = geom.lines[i]!;
      const b = geom.lines[j]!;
      if (a.layerId !== b.layerId) continue;
      if (a.netName && a.netName === b.netName) continue;
      const dist = lineLineDistance(a, b);
      if (dist < minSp) {
        out.push(
          d(
            'DRC_TRACE_SPACING',
            'error',
            `走线间距 ${mil2mm(dist).toFixed(3)}mm < ${r.minTraceSpacingMm}mm`,
            { net: a.netName, layer: String(a.layerId) },
            { actualMm: Number(mil2mm(dist).toFixed(3)), requiredMm: r.minTraceSpacingMm, other: b.netName },
          ),
        );
      }
    }
    for (const p of geom.pads) {
      const a = geom.lines[i]!;
      if (a.layerId !== p.layerId) continue;
      if (a.netName && a.netName === p.netName) continue;
      const dist = padLineDistance(p, a);
      if (dist < clr) {
        out.push(
          d(
            'DRC_PAD_TRACE',
            'error',
            `焊盘 ${p.num} 与走线间距 ${mil2mm(dist).toFixed(3)}mm < ${r.minClearanceMm}mm`,
            { refdes: ownerOf(p.num), net: a.netName, layer: String(a.layerId) },
            { actualMm: Number(mil2mm(dist).toFixed(3)), requiredMm: r.minClearanceMm },
          ),
        );
      }
    }
  }

  return { diagnostics: out, geometry: geom };
}
