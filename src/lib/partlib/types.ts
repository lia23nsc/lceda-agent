/**
 * 器件与价格的数据类型。
 *
 * 设计要点（来自 UI 审计与 D-003 实测）：
 *  1. 金额必须带币种——LCSC 国际站是 USD，立创商城国内站是 CNY，混用会让成本模型差 6~7 倍；
 *  2. 「单价」永远不是一个数，而是一条**阶梯**（qty → unit price），成本必须按实际采购量落档；
 *  3. 每条报价必须能回答「从哪来、什么时候拿的、还新不新」——这是可审计的前提。
 */

// ---------------------------------------------------------------------------
// 金额
// ---------------------------------------------------------------------------

export type Currency = 'CNY' | 'USD';

/** 带币种的金额。UI 只许格式化，不许做跨币种运算。 */
export type Money = {
  amount: number;
  currency: Currency;
};

export function money(amount: number, currency: Currency): Money {
  return { amount, currency };
}

export function formatMoney(m: Money): string {
  const sym = m.currency === 'CNY' ? '¥' : '$';
  return `${sym}${m.amount.toFixed(4)}`;
}

/** 只允许同币种相加，避免静默串币 */
export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new TypeError(`不能直接相加不同币种：${a.currency} + ${b.currency}`);
  }
  return { amount: a.amount + b.amount, currency: a.currency };
}

// ---------------------------------------------------------------------------
// 价格阶梯
// ---------------------------------------------------------------------------

/** 一个价格档位：采购量 ≥ qty 时单价为 unit */
export type PriceTier = {
  qty: number;
  unit: Money;
};

/** 报价的产地与新鲜度 */
export type QuoteRegion = 'intl' | 'cn';
export type QuoteSource = 'lcsc-api' | 'szlcsc-session' | 'manual-csv' | 'manual-json';
export type Freshness = 'fresh' | 'stale' | 'manual';

/** 一次价格查询的完整结果 */
export type PriceQuote = {
  /** C 码，如 C8734 */
  lcsc: string;
  region: QuoteRegion;
  currency: Currency;
  tiers: PriceTier[];
  /** 最小起订量 */
  moq: number;
  /** 可售库存（注意：不同仓/不同站点口径不同） */
  stock: number;
  source: QuoteSource;
  /** ISO 时间戳 */
  fetchedAt: string;
  freshness: Freshness;
  /** 原始响应中的可疑点，供人工核查 */
  warnings: string[];
};

// ---------------------------------------------------------------------------
// 器件元信息
// ---------------------------------------------------------------------------

export type PartClass = 'Basic' | 'Extended' | 'Unknown';

export type PartMeta = {
  lcsc: string;
  mpn: string;
  manufacturer: string;
  package: string;
  partClass: PartClass;
  /** 数据手册直链（可能为空） */
  datasheetUrl?: string;
  /** 是否为可 SMT 贴片器件（立创 SMT 库存 > 0） */
  smtCapable?: boolean;
  /** 结构化参数（型号 → 值） */
  attributes?: Record<string, string>;
};

// ---------------------------------------------------------------------------
// 阶梯取值
// ---------------------------------------------------------------------------

/**
 * 按采购量选择单价：取「qty ≤ 采购量」中最大的那一档。
 * 采购量小于最小档时按最小档计价（真实报价即如此，且 MOQ 会另行提示）。
 */
export function unitPriceAt(tiers: PriceTier[], qty: number): Money | null {
  if (tiers.length === 0) return null;
  const sorted = [...tiers].sort((a, b) => a.qty - b.qty);
  let chosen = sorted[0]!;
  for (const t of sorted) {
    if (qty >= t.qty) chosen = t;
    else break;
  }
  return chosen.unit;
}

/** 某采购量下的料费合计 */
export function lineCostAt(tiers: PriceTier[], qty: number): Money | null {
  const unit = unitPriceAt(tiers, qty);
  if (!unit) return null;
  return { amount: unit.amount * qty, currency: unit.currency };
}

/**
 * 阶梯健康检查：单调不增（买得多不应更贵）。
 * 接口数据偶尔会给出异常阶梯，这里当作数据质量问题报出来而不是静默接受。
 */
export function checkTierMonotonic(tiers: PriceTier[]): string[] {
  const problems: string[] = [];
  const sorted = [...tiers].sort((a, b) => a.qty - b.qty);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (cur.unit.amount > prev.unit.amount) {
      problems.push(
        `阶梯非单调：${cur.qty} 件单价 ${cur.unit.amount} 高于 ${prev.qty} 件的 ${prev.unit.amount}`,
      );
    }
    if (cur.qty <= prev.qty) {
      problems.push(`阶梯数量未递增：${prev.qty} → ${cur.qty}`);
    }
  }
  if (sorted.length > 0 && sorted[0]!.qty > 1 && sorted[0]!.qty !== 1) {
    problems.push(`最低档数量为 ${sorted[0]!.qty}，不是 1`);
  }
  return problems;
}

/**
 * 跳档建议：真实采购里常见「买 100 件比买 250 件还贵」。
 * 返回能让总价更低的最小采购量；没有则返回 null。
 */
export function suggestBetterTier(
  tiers: PriceTier[],
  qty: number,
): { recommendedQty: number; upsizedLineCost: Money; currentLineCost: Money; extraQty: number } | null {
  const current = lineCostAt(tiers, qty);
  if (!current || tiers.length === 0) return null;

  let best: { q: number; cost: Money } | null = null;
  const sorted = [...tiers].sort((a, b) => a.qty - b.qty);
  for (const t of sorted) {
    if (t.qty <= qty) continue;
    const cost = lineCostAt(tiers, t.qty);
    if (!cost) continue;
    if (cost.amount < current.amount && (!best || cost.amount < best.cost.amount)) {
      best = { q: t.qty, cost };
    }
  }
  if (!best) return null;
  return {
    recommendedQty: best.q,
    upsizedLineCost: best.cost,
    currentLineCost: current,
    extraQty: best.q - qty,
  };
}
