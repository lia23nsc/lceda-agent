/**
 * LCSC（立创商城）器件数据客户端。
 *
 * 实测事实（2026-12，D-003 / 本文件注释为准）：
 *  - 搜索接口 `GET https://easyeda.com/api/eda/product/list?keyword=…`
 *    返回 mpn/封装/厂牌/库存/**价格阶梯**，币种为 **USD**（LCSC 国际站）。
 *  - 详情接口 `GET https://easyeda.com/api/products/{C码}/components`
 *    返回符号与封装矢量行、封装名、MOQ、`lcsc`（USD 单值）与 `szlcsc`（CNY 单值）。
 *  - ⚠️ `lcsc.price`（单值）经常与阶梯的 1 pc 档不一致（实测 C8734：2.3981 vs 1.4605），
 *    因此**成本计算一律以阶梯为准**，单值只作参考并记 warning。
 *  - ⚠️ `szlcsc.price` 是立创商城国内价，但为**缓存值、可能严重过期**
 *    （实测 C8734：14.18 CNY，而商城整盘价折算约 5.51 CNY/颗）。**不可直接用于成本模型。**
 *  - ⚠️ 立创商城（szlcsc）的国内阶梯价有 ACL 保护，匿名 HTTP 与 headless 渲染均拿不到，
 *    只能通过「用户登录态（CDP）」或「官方商务 API」获取，见 docs/11-价格同步.md。
 */

import type { Money, PartClass, PartMeta, PriceQuote, PriceTier } from './types.ts';
import { checkTierMonotonic } from './types.ts';
import { requireSource } from './data-policy.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type LcscClientOptions = {
  /** 单次请求超时（ms） */
  timeoutMs?: number;
  /** 失败重试次数 */
  retries?: number;
  /** 请求之间的最小间隔（ms），避免把对方打疼 */
  minIntervalMs?: number;
  /** 注入用的 fetch（测试可替换） */
  fetchImpl?: typeof fetch;
};

export type SearchHit = {
  lcsc: string;
  mpn: string;
  manufacturer: string;
  package: string;
  stock: number;
  tiers: PriceTier[];
  /** `[[qty, unitPrice, unitPriceAlt], …]` 的原始串，便于排查 */
  rawTiers: unknown;
};

export type PartDetail = {
  meta: PartMeta;
  /** 来自详情接口的参考单价（可能过期或与阶梯不一致） */
  quote: PriceQuote;
};

type RawTier = [number, string, string?];

function parseTiers(raw: unknown, currency: Money['currency']): { tiers: PriceTier[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!Array.isArray(raw)) return { tiers: [], warnings: ['price 字段不是数组'] };

  const tiers: PriceTier[] = [];
  for (const row of raw as RawTier[]) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const qty = Number(row[0]);
    const unit = Number(row[1]);
    if (!Number.isFinite(qty) || !Number.isFinite(unit) || qty <= 0) {
      warnings.push(`跳过非法价格档：${JSON.stringify(row)}`);
      continue;
    }
    tiers.push({ qty, unit: { amount: unit, currency } });
    // 第 3 项与第 2 项不一致时记下来（可能是折扣后价）
    const alt = row[2] === undefined ? Number.NaN : Number(row[2]);
    if (Number.isFinite(alt) && Math.abs(alt - unit) > 1e-9) {
      warnings.push(`档位 ${qty} 存在两个价格：${unit} / ${alt}，已取前者`);
    }
  }
  warnings.push(...checkTierMonotonic(tiers));
  return { tiers, warnings };
}

export class LcscClient {
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private lastCallAt = 0;

  constructor(opts: LcscClientOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.retries = opts.retries ?? 2;
    this.minIntervalMs = opts.minIntervalMs ?? 400;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async throttle(): Promise<void> {
    const wait = this.lastCallAt + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCallAt = Date.now();
  }

  private async getJson(url: string): Promise<unknown> {
    requireSource('easyeda');
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      await this.throttle();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          headers: {
            'User-Agent': UA,
            Accept: 'application/json, text/plain, */*',
            Referer: 'https://easyeda.com/',
          },
          signal: ac.signal,
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (!text.trimStart().startsWith('{')) {
          // 被风控时返回的是 HTML，不是 JSON
          throw new Error(`响应不是 JSON（前 80 字符：${text.slice(0, 80).replace(/\s+/g, ' ')}）`);
        }
        return JSON.parse(text);
      } catch (err) {
        lastErr = err;
        if (attempt < this.retries) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`请求失败（已重试 ${this.retries} 次）：${url} → ${(lastErr as Error).message}`);
  }

  /** 关键词搜索：型号 / C 码 / 描述 */
  async search(keyword: string, opts: { pageSize?: number } = {}): Promise<SearchHit[]> {
    const url =
      `https://easyeda.com/api/eda/product/list?keyword=${encodeURIComponent(keyword)}` +
      `&currentPage=1&pageSize=${opts.pageSize ?? 10}`;
    const data = (await this.getJson(url)) as {
      code?: number;
      result?: { productList?: Array<Record<string, unknown>> };
    };
    if (data.code !== 200) throw new Error(`搜索接口返回 code=${data.code}`);

    const list = data.result?.productList ?? [];
    return list.map((p) => {
      const { tiers } = parseTiers(p.price, 'USD');
      return {
        lcsc: String(p.number ?? ''),
        mpn: String(p.mpn ?? ''),
        manufacturer: String(p.manufacturer ?? ''),
        package: String(p.package ?? ''),
        stock: Number(p.stock ?? 0),
        tiers,
        rawTiers: p.price,
      };
    });
  }

  /** 按 C 码取详情（含符号/封装，本方法只解析元信息与报价） */
  async fetchPart(lcsc: string): Promise<PartDetail> {
    const url = `https://easyeda.com/api/products/${encodeURIComponent(lcsc)}/components`;
    const data = (await this.getJson(url)) as {
      success?: boolean;
      result?: Record<string, unknown>;
    };
    if (data.success !== true || !data.result) throw new Error(`详情接口返回异常：${lcsc}`);

    const r = data.result;
    const head = (r.dataStr as { head?: { c_para?: Record<string, string> } } | undefined)?.head;
    const cpara = head?.c_para ?? {};
    const pkg = r.packageDetail as { title?: string } | undefined;
    const lcscRec = r.lcsc as
      | { number?: string; price?: number; stock?: number; min?: number }
      | undefined;

    const warnings: string[] = [];
    const partClass: PartClass =
      cpara['JLCPCB Part Class'] === 'Basic Part'
        ? 'Basic'
        : cpara['JLCPCB Part Class'] === 'Extended Part'
          ? 'Extended'
          : 'Unknown';

    const single = Number(lcscRec?.price ?? NaN);
    const tiers: PriceTier[] =
      Number.isFinite(single) && single > 0
        ? [{ qty: 1, unit: { amount: single, currency: 'USD' } }]
        : [];
    if (tiers.length > 0) {
      warnings.push(
        '详情接口只给单值单价（USD），不是阶梯；成本计算请改用 search() 拿到的阶梯，两者可能不一致',
      );
    }

    const meta: PartMeta = {
      lcsc: String(lcscRec?.number ?? lcsc),
      mpn: String(cpara['Manufacturer Part'] ?? ''),
      manufacturer: String(cpara['Manufacturer'] ?? ''),
      package: String(pkg?.title ?? cpara['package'] ?? ''),
      partClass,
    };

    const quote: PriceQuote = {
      lcsc: meta.lcsc,
      region: 'intl',
      currency: 'USD',
      tiers,
      moq: Number(lcscRec?.min ?? 1),
      stock: Number(lcscRec?.stock ?? 0),
      source: 'lcsc-api',
      fetchedAt: new Date().toISOString(),
      freshness: 'fresh',
      warnings,
    };

    return { meta, quote };
  }
}

/** 把 search 的命中结果转成统一报价结构 */
export function hitToQuote(hit: SearchHit): PriceQuote {
  const warnings: string[] = [];
  if (hit.tiers.length === 0) warnings.push('该器件没有可用阶梯价');
  const moq = hit.tiers.length > 0 ? Math.min(...hit.tiers.map((t) => t.qty)) : 1;
  return {
    lcsc: hit.lcsc,
    region: 'intl',
    currency: 'USD',
    tiers: hit.tiers,
    moq,
    stock: hit.stock,
    source: 'lcsc-api',
    fetchedAt: new Date().toISOString(),
    freshness: 'fresh',
    warnings,
  };
}
