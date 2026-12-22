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
  padsOverlap,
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

  // 1) 焊盘间距
  //
  // **同封装内部不能一律豁免。**
  // 原来写的是「同封装内部 skip」，结果实测漏掉了真正的灾难：
  // 某个 SOT-23-5 封装焊盘高 39.4mil、而引脚 pitch 只有 37.4mil，
  // 相邻焊盘**物理重叠 2mil** —— GND 和 VBUS 焊盘直接粘在一起。
  // 因为被豁免，DRC 一声不响；飞线随之混乱（GND 的飞线端点落到 VBUS 焊盘上）、
  // 布线怎么绕都短路。这种问题必须报出来。
  //
  // 现在的策略：
  //   · 同封装内部：只查「重叠」（距离 ≤ 0），间距不足不报（本来就应该密）
  //   · 不同封装：照常查 clearance
  const pads = geom.pads;
  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      const a = pads[i]!;
      const b = pads[j]!;
      if (a.layerId !== b.layerId) continue;
      const sameFootprint = ownerOf(a.num) === ownerOf(b.num);
      const sameNet = !!(a.netName && a.netName === b.netName);
      if (sameNet) continue; // 同网络本来就该连在一起
      const dist = padDistance(a, b);

      if (sameFootprint) {
        // 同封装内部只报重叠（物理短路）
        if (padsOverlap(a, b)) {
          out.push(
            d(
              'DRC_PAD_OVERLAP',
              'error',
              `焊盘 ${a.num}(${a.netName || '无名'}) 与 ${b.num}(${b.netName || '无名'}) **物理重叠**` +
                `（间距 ${mil2mm(dist).toFixed(3)}mm）——封装本身有问题，焊盘比引脚间距还大`,
              { refdes: ownerOf(a.num), x: mil2mm(a.x), y: mil2mm(a.y), layer: String(a.layerId) },
              { other: b.num, otherNet: b.netName },
              '这个封装两个焊盘叠在一起，出厂就短路。换一个封装合理的同规格器件，或重建封装把焊盘缩小',
            ),
          );
        }
        continue;
      }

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

  // 5) 过孔：压到异网络焊盘上会直接短路（双面板必查）
  //
  // 踩过的真实事故：EDA 给的飞线端点有时正好落在**别人焊盘**的位置，
  // 照着端点打过孔 = 在 VBUS 焊盘上钻一个 GND 孔。
  // 之前 extract 根本没提过孔、DRC 也没查，这种短路完全看不见。
  const vias = geom.vias ?? [];
  for (const v of vias) {
    if (!v.diameter || !Number.isFinite(v.x) || !Number.isFinite(v.y)) continue;
    for (const p of geom.pads) {
      // 同网络：过孔就该连到这个焊盘，不算问题
      if (v.netName && v.netName === p.netName) continue;
      const dx = Math.abs(v.x - p.x);
      const dy = Math.abs(v.y - p.y);
      // 过孔外径与焊盘矩形有交叠即视为压到
      if (dx < p.w / 2 + v.diameter / 2 && dy < p.h / 2 + v.diameter / 2) {
        out.push(
          d(
            'DRC_VIA_PAD',
            'error',
            `过孔 ${v.netName || '(无名)'} 压在焊盘 ${p.num}(${p.netName || '无名'}) 上——短路`,
            { refdes: ownerOf(p.num), net: v.netName, layer: v.copperSpan?.join('→') ?? String(v.layerId ?? '未知') },
            { other: p.num, otherNet: p.netName },
            '把过孔挪到焊盘禁布区之外；如果是换层布线自动打的孔，说明该引脚被包死了，需要调整器件位置',
          ),
        );
      }
    }
  }
  // 过孔之间互压（同网络可以合并，异网络不允许）
  for (let i = 0; i < vias.length; i++) {
    for (let j = i + 1; j < vias.length; j++) {
      const a = vias[i]!;
      const b = vias[j]!;
      if (a.netName && a.netName === b.netName) continue;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist < (a.diameter + b.diameter) / 2) {
        out.push(
          d(
            'DRC_VIA_VIA',
            'error',
            `过孔 ${a.netName || '(无名)'} 与 ${b.netName || '(无名)'} 交叠（间距 ${mil2mm(dist).toFixed(3)}mm）`,
            { net: a.netName },
            { other: b.netName, actualMm: Number(mil2mm(dist).toFixed(3)) },
            '挪开其中一个过孔',
          ),
        );
      }
    }
  }

  return { diagnostics: out, geometry: geom };
}
