/**
 * DFM（可制造性检查）：对照嘉立创工艺能力表判定。
 *
 * 规则来源是 `rules/dfm-jlc-{cn,global}.yaml`（从官方工艺页提取，带来源行与置信度）。
 * 两份表口径不同（中国站 1–64 层 / 板厚 0.4–4.8mm；海外站 1–32 层 / 0.4–4.5mm），
 * 所以必须按 site 选表，不能混用。
 *
 * 刻意保留 `needsReview` 的规则不参与判定——宁可漏检，也不拿"没核对过的数字"当判据。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { enabled } from '../../lib/partlib/data-policy.ts';
import type { Diagnostic } from '../../lib/eprj3/validate.ts';
import { extractGeometry, mil2mm } from './geometry.ts';
import type { PcbGeometry } from './geometry.ts';

export type DfmRule = {
  id: string;
  label: string;
  value: unknown;
  unit?: string;
  confidence: 'parsed' | 'needsReview';
  sourceRow?: string;
};

export type DfmRuleTable = {
  site: 'cn' | 'global';
  name: string;
  rules: DfmRule[];
};

const RULES_DIR = resolve(import.meta.dirname, '../../../rules');

/**
 * 极简 YAML 读取器：只认我们自己生成的那种扁平结构（rules: 下的 - id/label/value/...）。
 * 不引第三方 YAML 库，是为了保持"零运行时依赖"。
 */
export function parseDfmYaml(text: string): DfmRuleTable {
  let site: 'cn' | 'global' = 'cn';
  let name = '';
  const rules: DfmRule[] = [];
  let cur: Partial<DfmRule> | null = null;

  const flush = (): void => {
    if (cur && cur.id) {
      rules.push({
        id: cur.id,
        label: cur.label ?? cur.id,
        value: cur.value ?? null,
        ...(cur.unit ? { unit: cur.unit } : {}),
        confidence: cur.confidence ?? 'needsReview',
        ...(cur.sourceRow ? { sourceRow: cur.sourceRow } : {}),
      });
    }
    cur = null;
  };

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const top = /^(site|name):\s*(.+)$/.exec(line);
    if (top) {
      if (top[1] === 'site') site = top[2]!.trim().replace(/"/g, '') === 'global' ? 'global' : 'cn';
      else name = top[2]!.trim().replace(/^"|"$/g, '');
      continue;
    }

    const idLine = /^\s+-\s+id:\s*(.+)$/.exec(line);
    if (idLine) {
      flush();
      cur = { id: idLine[1]!.trim() };
      continue;
    }
    if (!cur) continue;

    const kv = /^\s+(label|value|unit|confidence|sourceRow):\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const val = kv[2]!.trim();
    if (key === 'label') cur.label = val.replace(/^"|"$/g, '');
    else if (key === 'unit') cur.unit = val.replace(/^"|"$/g, '');
    else if (key === 'confidence') cur.confidence = val === 'parsed' ? 'parsed' : 'needsReview';
    else if (key === 'sourceRow') cur.sourceRow = val.replace(/^"|"$/g, '');
    else if (key === 'value') {
      try {
        cur.value = JSON.parse(val);
      } catch {
        const n = Number(val);
        cur.value = Number.isFinite(n) ? n : val;
      }
    }
  }
  flush();

  return { site, name, rules };
}

export function loadDfmTable(site: 'cn' | 'global' = 'cn', dir = RULES_DIR): DfmRuleTable | null {
  if (resolve(dir) === RULES_DIR && !enabled('dfm-local')) return null;
  const p = join(dir, `dfm-jlc-${site}.yaml`);
  if (!existsSync(p)) return null;
  try {
    return parseDfmYaml(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

export type DfmContext = {
  /** 板尺寸（mm） */
  boardWMm?: number;
  boardHMm?: number;
  layerCount?: number;
  minTraceWidthMm?: number;
};

function d(code: string, sev: Diagnostic['severity'], msg: string, evidence?: Record<string, unknown>, fixHint?: string): Diagnostic {
  return {
    code,
    severity: sev,
    ruleId: 'kernel/dfm',
    message: msg,
    ...(evidence ? { evidence } : {}),
    ...(fixHint ? { fixHint } : {}),
  };
}

/** 从 PCB 文本推导 DFM 上下文 */
export function contextFromPcb(text: string): DfmContext {
  return contextFromGeometry(extractGeometry(text));
}

/**
 * 从几何直接推导 DFM 上下文（A 路径用：编辑器能读几何但没有 eprj3 文本）。
 */
export function contextFromGeometry(g: PcbGeometry): DfmContext {
  const lines = g.lines.filter((l) => l.width > 0);
  return {
    ...(g.board ? { boardWMm: mil2mm(g.board.bbox.w), boardHMm: mil2mm(g.board.bbox.h) } : {}),
    ...(g.layerCount != null ? { layerCount: g.layerCount } : {}),
    ...(lines.length ? { minTraceWidthMm: Math.min(...lines.map((l) => mil2mm(l.width))) } : {}),
  };
}

export function runDfm(
  ctx: DfmContext,
  table: DfmRuleTable,
): { diagnostics: Diagnostic[]; checked: string[]; skipped: string[] } {
  const out: Diagnostic[] = [];
  const checked: string[] = [];
  const skipped: string[] = [];

  const byId = new Map(table.rules.map((r) => [r.id, r]));
  const usable = (id: string): DfmRule | null => {
    const r = byId.get(id);
    if (!r) return null;
    if (r.confidence !== 'parsed') {
      skipped.push(`${id}（未核对：${r.label}）`);
      return null;
    }
    return r;
  };

  // 板尺寸
  if (ctx.boardWMm !== undefined && ctx.boardHMm !== undefined) {
    const min = usable('minDimension');
    if (min && typeof min.value === 'object' && min.value !== null) {
      const v = min.value as { w?: number; h?: number };
      checked.push('minDimension');
      if (v.w && v.h && (ctx.boardWMm < v.w || ctx.boardHMm < v.h)) {
        out.push(
          d('DFM_BOARD_TOO_SMALL', 'error', `板 ${ctx.boardWMm.toFixed(1)}×${ctx.boardHMm.toFixed(1)}mm 小于工艺下限 ${v.w}×${v.h}mm`, { actual: [ctx.boardWMm, ctx.boardHMm], required: [v.w, v.h] }),
        );
      }
    }
  }

  // 层数
  if (ctx.layerCount === undefined) {
    if (table.rules.some(r => r.id === 'layerCount')) skipped.push('layerCount（缺输入数据）');
  } else {
    const lc = usable('layerCount');
    if (lc && typeof lc.value === 'object' && lc.value !== null) {
      const v = lc.value as { min?: number; max?: number };
      checked.push('layerCount');
      if ((v.min && ctx.layerCount < v.min) || (v.max && ctx.layerCount > v.max)) {
        out.push(
          d('DFM_LAYER_COUNT', 'error', `层数 ${ctx.layerCount} 超出工艺范围 ${v.min}–${v.max}`, { actual: ctx.layerCount, required: v }),
        );
      }
    }
  }

  // 线宽
  if (ctx.minTraceWidthMm !== undefined) {
    const tw = usable('minTraceWidth');
    if (tw && typeof tw.value === 'number') {
      checked.push('minTraceWidth');
      if (ctx.minTraceWidthMm < tw.value) {
        out.push(
          d('DFM_MIN_TRACE_WIDTH', 'error', `最细走线 ${ctx.minTraceWidthMm.toFixed(3)}mm < 工艺下限 ${tw.value}mm`, { actual: ctx.minTraceWidthMm, required: tw.value }),
        );
      }
    }
  }

  // 规则表里存在但我们还没有对应数据的规则，明确列为未检查
  for (const r of table.rules) {
    if (checked.includes(r.id) || r.id === 'minDimension' || r.id === 'layerCount' || r.id === 'minTraceWidth') continue;
    if (r.confidence !== 'parsed') skipped.push(`${r.id}（未核对）`);
    else skipped.push(`${r.id}（缺输入数据）`);
  }

  return { diagnostics: out, checked, skipped };
}
