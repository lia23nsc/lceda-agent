/**
 * 价格解析编排：把多个数据源拼成一个「可信任的报价」，并算成本。
 *
 * 优先级（高 → 低）：
 *   1. 手工导入（CNY 阶梯，用户从立创商城拿到的真实价）——最可信
 *   2. 本地快照（未过期）
 *   3. LCSC 国际站实时阶梯（USD）—— 需要汇率折算才能进 CNY 成本模型
 *   4. 本地快照（已过期）—— 仍可用，但标 stale
 *
 * 三条硬规则：
 *   · 币种必须显式；USD 进 CNY 成本模型必须走汇率折算，且折算结果标 `estimated`
 *   · 不同源之间的价格差异超过阈值要报警，而不是静默取一个
 *   · 成本汇总只允许同币种相加
 */

import { LcscClient, hitToQuote } from './lcsc.ts';
import { PartCache } from './cache.ts';
import { loadManualFile } from './manual.ts';
import type { Currency, Money, PriceQuote } from './types.ts';
import { addMoney, unitPriceAt } from './types.ts';

// ---------------------------------------------------------------------------
// 汇率
// ---------------------------------------------------------------------------

export type FxConfig = {
  usdToCny: number;
  /** 汇率来源说明，写进证据 */
  note: string;
  updatedAt: string;
};

/** 从环境变量读汇率；没有就返回 null（不猜默认值） */
export function fxFromEnv(): FxConfig | null {
  const raw = process.env.WISH_USD_CNY;
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { usdToCny: n, note: 'env WISH_USD_CNY', updatedAt: new Date().toISOString() };
}

/** 折算时统一舍入到 6 位小数，避免 10.369549999999998 这类尾数污染成本表 */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function convert(m: Money, to: Currency, fx: FxConfig | null): Money | null {
  if (m.currency === to) return m;
  if (!fx) return null;
  if (m.currency === 'USD' && to === 'CNY') return { amount: round6(m.amount * fx.usdToCny), currency: 'CNY' };
  if (m.currency === 'CNY' && to === 'USD') return { amount: round6(m.amount / fx.usdToCny), currency: 'USD' };
  return null;
}

// ---------------------------------------------------------------------------
// 解析结果
// ---------------------------------------------------------------------------

export type ResolvedPrice = {
  lcsc: string;
  quote: PriceQuote;
  /** 是否经过汇率折算 */
  converted: boolean;
  /** 折算后用于成本模型的阶梯（币种已统一） */
  tiersIn: Money['currency'];
  notes: string[];
};

export type ResolveOptions = {
  cacheDir?: string;
  /** 允许联网刷新 */
  online?: boolean;
  client?: LcscClient;
  cache?: PartCache;
  fx?: FxConfig | null;
};

export class PriceResolver {
  private readonly cache: PartCache;
  private readonly client: LcscClient;
  private readonly online: boolean;
  private readonly fx: FxConfig | null;
  private readonly manual = new Map<string, PriceQuote>();

  constructor(opts: ResolveOptions = {}) {
    this.cache = opts.cache ?? new PartCache({ dir: opts.cacheDir });
    this.client = opts.client ?? new LcscClient();
    this.online = opts.online ?? true;
    this.fx = opts.fx === undefined ? fxFromEnv() : opts.fx;
  }

  /** 载入手工价格表（覆盖同一 C 码的其他来源） */
  loadManual(path: string, defaultCurrency?: Currency): string[] {
    const { quotes, errors } = loadManualFile(path, defaultCurrency);
    for (const [k, v] of quotes) this.manual.set(k, v);
    return errors;
  }

  /**
   * 解析一个器件的报价。
   * 返回的 quote 一定是「可用的阶梯」，currency 为原始币种；
   * 若需要 CNY，调用方用 convertQuote() 显式折算。
   */
  async resolve(lcsc: string): Promise<ResolvedPrice> {
    const notes: string[] = [];

    // 1. 手工价最高优先
    const manual = this.manual.get(lcsc.toUpperCase());
    if (manual) {
      notes.push('使用手工导入价格（来源：manual）');
      return { lcsc, quote: manual, converted: false, tiersIn: manual.currency, notes };
    }

    // 2. 快照（新鲜优先，过期也可用）
    const cached = this.cache.read(lcsc);
    if (cached && cached.quote.freshness === 'fresh') {
      notes.push(`使用本地快照（${cached.cachedAt}）`);
      return { lcsc, quote: cached.quote, converted: false, tiersIn: cached.quote.currency, notes };
    }

    // 3. 联网取实时阶梯
    if (this.online) {
      try {
        const hits = await this.client.search(lcsc, { pageSize: 10 });
        const hit = hits.find((h) => h.lcsc.toUpperCase() === lcsc.toUpperCase()) ?? hits[0];
        if (hit && hit.tiers.length > 0) {
          const quote = hitToQuote(hit);
          this.cache.write(lcsc, {
            meta: {
              lcsc: quote.lcsc,
              mpn: hit.mpn,
              manufacturer: hit.manufacturer,
              package: hit.package,
              partClass: 'Unknown',
            },
            quote,
          });
          notes.push(`实时拉取成功（${quote.tiers.length} 个价格档）`);

          // 与过期快照比对，差异过大要提示
          if (cached && cached.quote.tiers.length > 0) {
            const a = cached.quote.tiers[0]!.unit.amount;
            const b = quote.tiers[0]!.unit.amount;
            if (a > 0 && Math.abs(b - a) / a > 0.2) {
              notes.push(`⚠ 与上次快照差异 ${(((b - a) / a) * 100).toFixed(1)}%（${a} → ${b}）`);
            }
          }
          return { lcsc, quote, converted: false, tiersIn: quote.currency, notes };
        }
        notes.push('实时接口未返回阶梯价');
      } catch (err) {
        notes.push(`实时拉取失败：${(err as Error).message}`);
      }
    }

    // 4. 过期快照兜底
    if (cached) {
      notes.push(`实时不可用，回退到过期快照（${cached.cachedAt}）`);
      return { lcsc, quote: cached.quote, converted: false, tiersIn: cached.quote.currency, notes };
    }

    throw new Error(`无法获得 ${lcsc} 的价格：无手工价、无快照、实时不可用`);
  }

  /** 把报价折算到目标币种（用于统一成本模型） */
  convertQuote(resolved: ResolvedPrice, to: Currency): ResolvedPrice {
    const q = resolved.quote;
    if (q.currency === to) return resolved;
    if (!this.fx) {
      throw new Error(
        `需要把 ${q.currency} 折算为 ${to}，但未配置汇率。设置环境变量 WISH_USD_CNY，或用 --manual 导入 CNY 价格表`,
      );
    }
    const tiers = q.tiers.map((t) => ({
      qty: t.qty,
      unit: convert(t.unit, to, this.fx)!,
    }));
    return {
      ...resolved,
      quote: { ...q, tiers, currency: to },
      converted: true,
      tiersIn: to,
      notes: [...resolved.notes, `已按汇率 ${this.fx.usdToCny}（${this.fx.note}）折算为 ${to}`],
    };
  }
}

// ---------------------------------------------------------------------------
// 成本汇总
// ---------------------------------------------------------------------------

export type BomLine = {
  lcsc: string;
  refdes: string[];
  qty: number;
};

export type BomCostResult = {
  currency: Currency;
  lines: Array<{ lcsc: string; qty: number; unit: Money; line: Money; source: string; freshness: string }>;
  materials: Money;
  /** 因缺价而无法计入的料号 */
  missing: string[];
};

/**
 * 计算 BOM 料费。所有行必须已折算到同一币种，否则直接报错——
 * 静默混币是最容易发生、也最难发现的成本错误。
 */
export function costBom(
  lines: BomLine[],
  prices: Map<string, ResolvedPrice>,
  currency: Currency,
): BomCostResult {
  const out: BomCostResult['lines'] = [];
  const missing: string[] = [];
  let total: Money = { amount: 0, currency };

  for (const line of lines) {
    const p = prices.get(line.lcsc.toUpperCase());
    if (!p) {
      missing.push(line.lcsc);
      continue;
    }
    if (p.quote.currency !== currency) {
      throw new Error(
        `币种不一致：${line.lcsc} 的报价是 ${p.quote.currency}，成本模型要求 ${currency}。请先折算。`,
      );
    }
    const unit = unitPriceAt(p.quote.tiers, line.qty);
    if (!unit) {
      missing.push(line.lcsc);
      continue;
    }
    const lineTotal: Money = { amount: unit.amount * line.qty, currency };
    total = addMoney(total, lineTotal);
    out.push({
      lcsc: line.lcsc,
      qty: line.qty,
      unit,
      line: lineTotal,
      source: p.quote.source,
      freshness: p.quote.freshness,
    });
  }

  return { currency, lines: out, materials: total, missing };
}
