/**
 * 选型决策引擎（第一版：硬约束剪枝 + 兼容性判定 + 帕累托前沿）。
 *
 * 设计立场（见 docs/05）：
 *  · 不给"最合适的一颗"，给**帕累托前沿 + 三档方案 + 淘汰理由**；
 *  · 性能与价格是多目标，不能塌缩成加权求和；
 *  · 兼容性必须是可判定的规则，不能靠感觉。
 */

import type { Diagnostic } from '../../lib/eprj3/validate.ts';

// ---------------------------------------------------------------------------
// 器件契约（选型的最小可比单元）
// ---------------------------------------------------------------------------

export type PartCandidate = {
  lcsc: string;
  mpn: string;
  package: string;
  partClass: 'Basic' | 'Extended' | 'Unknown';
  /** 单价（已折算到成本模型币种） */
  unitPrice: number;
  currency: 'CNY' | 'USD';
  stock: number;
  moq?: number;
  /** 归一化裕量 0..1（电压/电流/温度/时序取最小） */
  margin: number;
  /** 供货风险 0..1 */
  supplyRisk?: number;
  areaMm2?: number;
  powerMw?: number;
  /** 同封装的脚位指纹——没有它，"同封装可换料"是假话 */
  pinoutFingerprint?: string;
  /** 工作温度范围 */
  tempMinC?: number;
  tempMaxC?: number;
  lifecycle?: 'Active' | 'NRND' | 'EOL' | 'Unknown';
};

export type SlotRequirement = {
  /** 目标采购量（决定落档） */
  qty: number;
  /** 预算上限（单件） */
  budgetUnit?: number;
  tempMinC?: number;
  tempMaxC?: number;
  /** 至少需要多少库存 */
  minStock?: number;
  /** 与已选器件的兼容性上下文 */
  compat?: {
    /** 对端 IO 电平 */
    peerIoLevel?: 'CMOS3V3' | 'CMOS5V' | 'TTL' | 'OpenDrain' | 'Analog';
    /** 本器件 IO 电平（用于判定） */
    requiredIoLevel?: 'CMOS3V3' | 'CMOS5V' | 'TTL' | 'OpenDrain' | 'Analog';
    /** 已占用的封装指纹：同封装不同指纹禁止互换 */
    usedPinoutFingerprints?: Record<string, string>;
  };
};

// ---------------------------------------------------------------------------
// 淘汰与入选
// ---------------------------------------------------------------------------

export type RejectStage = 'hard' | 'compat' | 'dominated';

export type Rejected = {
  lcsc: string;
  stage: RejectStage;
  rule: string;
  detail: string;
};

export type Scored = {
  part: PartCandidate;
  margin: number;
  supplyRisk: number;
  areaMm2: number;
  powerMw: number;
};

export type SelectResult = {
  slot: string;
  currency: 'CNY' | 'USD';
  tiers: { 省钱: PartCandidate; 均衡: PartCandidate; 性能: PartCandidate } | null;
  frontier: PartCandidate[];
  rejected: Rejected[];
  tradeoff: string;
  diagnostics: Diagnostic[];
};

// ---------------------------------------------------------------------------
// ① 硬约束剪枝
// ---------------------------------------------------------------------------

export function pruneHard(
  parts: PartCandidate[],
  req: SlotRequirement,
): { kept: PartCandidate[]; rejected: Rejected[] } {
  const kept: PartCandidate[] = [];
  const rejected: Rejected[] = [];

  for (const p of parts) {
    if (req.budgetUnit !== undefined && p.unitPrice > req.budgetUnit) {
      rejected.push({
        lcsc: p.lcsc,
        stage: 'hard',
        rule: 'OVER_BUDGET',
        detail: `单价 ${p.unitPrice} 超过预算 ${req.budgetUnit}`,
      });
      continue;
    }
    if (req.minStock !== undefined && p.stock < req.minStock) {
      rejected.push({
        lcsc: p.lcsc,
        stage: 'hard',
        rule: 'STOCK_INSUFFICIENT',
        detail: `库存 ${p.stock} 低于需求 ${req.minStock}`,
      });
      continue;
    }
    if (p.lifecycle === 'EOL') {
      rejected.push({ lcsc: p.lcsc, stage: 'hard', rule: 'LIFECYCLE_EOL', detail: '已停产' });
      continue;
    }
    if (req.tempMinC !== undefined && p.tempMinC !== undefined && p.tempMinC > req.tempMinC) {
      rejected.push({
        lcsc: p.lcsc,
        stage: 'hard',
        rule: 'TEMP_RANGE',
        detail: `下限 ${p.tempMinC}°C 不覆盖需求 ${req.tempMinC}°C`,
      });
      continue;
    }
    if (req.tempMaxC !== undefined && p.tempMaxC !== undefined && p.tempMaxC < req.tempMaxC) {
      rejected.push({
        lcsc: p.lcsc,
        stage: 'hard',
        rule: 'TEMP_RANGE',
        detail: `上限 ${p.tempMaxC}°C 不覆盖需求 ${req.tempMaxC}°C`,
      });
      continue;
    }
    kept.push(p);
  }
  return { kept, rejected };
}

// ---------------------------------------------------------------------------
// ② 兼容性判定
// ---------------------------------------------------------------------------

export function checkCompat(part: PartCandidate, req: SlotRequirement): Rejected | null {
  const c = req.compat;
  if (!c) return null;

  const fingerprint = part.pinoutFingerprint;
  const used = c.usedPinoutFingerprints?.[part.package];
  if (used && fingerprint && used !== fingerprint) {
    return {
      lcsc: part.lcsc,
      stage: 'compat',
      rule: 'PINOUT_FINGERPRINT',
      detail: `同为 ${part.package}，但脚位指纹 ${fingerprint} 与已用 ${used} 不一致，不可互换`,
    };
  }

  if (c.peerIoLevel && c.requiredIoLevel && c.peerIoLevel !== c.requiredIoLevel) {
    return {
      lcsc: part.lcsc,
      stage: 'compat',
      rule: 'LEVEL_INCOMPATIBLE',
      detail: `IO 电平 ${c.requiredIoLevel} 与对端 ${c.peerIoLevel} 不匹配`,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// ③ 帕累托前沿
// ---------------------------------------------------------------------------

export function dominates(a: Scored, b: Scored): boolean {
  const notWorse =
    a.part.unitPrice <= b.part.unitPrice &&
    a.margin >= b.margin &&
    a.supplyRisk <= b.supplyRisk &&
    a.areaMm2 <= b.areaMm2 &&
    a.powerMw <= b.powerMw;
  const better =
    a.part.unitPrice < b.part.unitPrice ||
    a.margin > b.margin ||
    a.supplyRisk < b.supplyRisk ||
    a.areaMm2 < b.areaMm2 ||
    a.powerMw < b.powerMw;
  return notWorse && better;
}

export function paretoFrontier(parts: PartCandidate[]): { frontier: Scored[]; dominated: PartCandidate[] } {
  const scored: Scored[] = parts.map((p) => ({
    part: p,
    margin: p.margin,
    supplyRisk: p.supplyRisk ?? 0.5,
    areaMm2: p.areaMm2 ?? 0,
    powerMw: p.powerMw ?? 0,
  }));

  const frontier: Scored[] = [];
  const dominated: PartCandidate[] = [];
  for (const s of scored) {
    const isDominated = scored.some((o) => o !== s && dominates(o, s));
    if (isDominated) dominated.push(s.part);
    else frontier.push(s);
  }
  frontier.sort((a, b) => a.part.unitPrice - b.part.unitPrice);
  return { frontier, dominated };
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function buildTradeoff(cur: PartCandidate, other: PartCandidate): string {
  const dPrice = cur.unitPrice - other.unitPrice;
  const dMargin = (cur.margin - other.margin) * 100;
  const parts: string[] = [];
  parts.push(dPrice >= 0 ? `贵 ${fmt(dPrice)}` : `省 ${fmt(-dPrice)}`);
  if (Math.abs(dMargin) >= 1) parts.push(`裕量 ${dMargin > 0 ? '+' : ''}${dMargin.toFixed(0)}%`);
  if (cur.stock !== other.stock) parts.push(`库存 ${other.stock} → ${cur.stock}`);
  return parts.join('，');
}

export function select(
  slot: string,
  parts: PartCandidate[],
  req: SlotRequirement,
): SelectResult {
  const diagnostics: Diagnostic[] = [];
  if (parts.length === 0) {
    diagnostics.push({
      code: 'SELECT_NO_CANDIDATE',
      severity: 'error',
      ruleId: 'selection',
      message: `槽位 ${slot} 没有任何候选器件`,
    });
    return { slot, currency: 'CNY', tiers: null, frontier: [], rejected: [], tradeoff: '', diagnostics };
  }

  const currency = parts[0]!.currency;

  // ① 硬约束
  const { kept, rejected } = pruneHard(parts, req);

  // ② 兼容性
  const compatRejected: Rejected[] = [];
  const compatOk: PartCandidate[] = [];
  for (const p of kept) {
    const r = checkCompat(p, req);
    if (r) compatRejected.push(r);
    else compatOk.push(p);
  }

  // ③ 帕累托
  const { frontier, dominated } = paretoFrontier(compatOk);
  const rejectedAll: Rejected[] = [
    ...rejected,
    ...compatRejected,
    ...dominated.map((p) => ({
      lcsc: p.lcsc,
      stage: 'dominated' as const,
      rule: 'PARETO_DOMINATED',
      detail: '存在成本更低且各项不差的选择',
    })),
  ];

  if (frontier.length === 0) {
    diagnostics.push({
      code: 'SELECT_ALL_REJECTED',
      severity: 'error',
      ruleId: 'selection',
      message: `槽位 ${slot} 的候选全部被淘汰（${rejectedAll.length} 条理由）`,
    });
    return { slot, currency, tiers: null, frontier: [], rejected: rejectedAll, tradeoff: '', diagnostics };
  }

  const sorted = frontier.map((s) => s.part);
  const cheap = sorted[0]!;
  const perf = sorted.at(-1)!;
  const balanced = sorted[Math.floor((sorted.length - 1) / 2)] ?? cheap;

  const tradeoff =
    sorted.length === 1
      ? '前沿只有一个选项，无权衡空间'
      : `均衡档比省钱档${buildTradeoff(balanced, cheap)}；性能档比均衡档${buildTradeoff(perf, balanced)}`;

  return {
    slot,
    currency,
    tiers: { 省钱: cheap, 均衡: balanced, 性能: perf },
    frontier: sorted,
    rejected: rejectedAll,
    tradeoff,
    diagnostics,
  };
}
