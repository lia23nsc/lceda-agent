/**
 * 价格刷新（内核能力，不依赖任何宿主）。
 *
 * 供三个地方共用：
 *  · CLI 手动执行（scripts/refresh-prices.ts）
 *  · 内置调度器（src/agent/scheduler.ts）的 price-refresh 任务
 *  · 未来的 wishd 服务
 *
 * 三条安全约束（与文档一致）：
 *  1. 失败不中断：单个料号失败只记一笔；
 *  2. 只写快照，不改工程：价格变化只产生"待评估"，不改设计；
 *  3. 有变化才落变更日志。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PartCache } from './cache.ts';
import { LcscClient, hitToQuote } from './lcsc.ts';
import type { PriceQuote } from './types.ts';

export type PriceChange = {
  at: string;
  lcsc: string;
  field: 'price1' | 'priceBulk' | 'stock' | 'moq';
  from: number | null;
  to: number | null;
  pct?: number;
};

export type RefreshResult = {
  at: string;
  requested: number;
  ok: number;
  failed: Array<{ lcsc: string; error: string }>;
  changes: PriceChange[];
  latest: Record<string, { quote: PriceQuote; fetchedAt: string }>;
};

export type RefreshOptions = {
  codes: string[];
  /** 价格快照与 latest/changes 的落盘目录；不传则只更新逐料号快照 */
  outputDir?: string;
  cacheDir?: string;
  client?: LcscClient;
  onLog?: (msg: string) => void;
};

function summarise(q: PriceQuote): { first: number | null; bulkQty: number | null; bulk: number | null } {
  if (q.tiers.length === 0) return { first: null, bulkQty: null, bulk: null };
  const sorted = [...q.tiers].sort((a, b) => a.qty - b.qty);
  const last = sorted.at(-1)!;
  return { first: sorted[0]!.unit.amount, bulkQty: last.qty, bulk: last.unit.amount };
}

export async function refreshPrices(opts: RefreshOptions): Promise<RefreshResult> {
  const cache = opts.cacheDir ? new PartCache({ dir: opts.cacheDir }) : new PartCache();
  const client = opts.client ?? new LcscClient({ minIntervalMs: 800, retries: 2 });
  const log = opts.onLog ?? (() => {});

  const at = new Date().toISOString();
  const codes = [...new Set(opts.codes.map((c) => c.trim().toUpperCase()).filter((c) => /^C\d+$/.test(c)))];
  const changes: PriceChange[] = [];
  const failed: Array<{ lcsc: string; error: string }> = [];
  const latest: RefreshResult['latest'] = {};

  for (const lcsc of codes) {
    const before = cache.read(lcsc);
    try {
      const hits = await client.search(lcsc, { pageSize: 5 });
      const hit = hits.find((h) => h.lcsc.toUpperCase() === lcsc) ?? null;
      if (!hit || hit.tiers.length === 0) {
        failed.push({ lcsc, error: '接口未返回该料号的阶梯价' });
        log(`✘ ${lcsc}: 无阶梯价`);
        continue;
      }

      const quote = hitToQuote(hit);
      cache.write(lcsc, {
        meta: {
          lcsc: quote.lcsc,
          mpn: hit.mpn,
          manufacturer: hit.manufacturer,
          package: hit.package,
          partClass: 'Unknown',
        },
        quote,
      });
      latest[lcsc] = { quote, fetchedAt: at };

      if (before) {
        const a = summarise(before.quote);
        const b = summarise(quote);
        const cmp = (field: PriceChange['field'], from: number | null, to: number | null) => {
          if (from === null || to === null || from === to) return;
          const pct = from !== 0 ? ((to - from) / from) * 100 : undefined;
          changes.push({
            at,
            lcsc,
            field,
            from,
            to,
            ...(pct !== undefined ? { pct: Number(pct.toFixed(2)) } : {}),
          });
        };
        cmp('price1', a.first, b.first);
        cmp('priceBulk', a.bulk, b.bulk);
        cmp('stock', before.quote.stock, quote.stock);
        cmp('moq', before.quote.moq, quote.moq);
      }
      log(`✔ ${lcsc}`);
    } catch (err) {
      failed.push({ lcsc, error: (err as Error).message });
      log(`✘ ${lcsc}: ${(err as Error).message}`);
    }
  }

  if (opts.outputDir) {
    const latestPath = join(opts.outputDir, 'latest.json');
    const changesPath = join(opts.outputDir, 'changes.jsonl');
    mkdirSync(dirname(latestPath), { recursive: true });
    writeFileSync(
      latestPath,
      JSON.stringify({ refreshedAt: at, currency: 'USD', region: 'intl', items: latest }, null, 2),
      'utf-8',
    );
    if (changes.length > 0) {
      appendFileSync(changesPath, changes.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf-8');
    }
  }

  return { at, requested: codes.length, ok: codes.length - failed.length, failed, changes, latest };
}

/** 从 watchlist 文件读料号 */
export function loadWatchlist(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { items?: Array<{ lcsc: string }> };
    return (raw.items ?? []).map((i) => i.lcsc).filter(Boolean);
  } catch {
    return [];
  }
}
