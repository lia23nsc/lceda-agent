/**
 * 价格与器件元信息的本地快照缓存。
 *
 * 为什么必须有缓存：
 *  1. 成本模型必须可复现——同一份工程两次导出不能因为"今天涨价了"而结果不同；
 *  2. 断网时仍要能算成本（工程师在会议室里没有网也会用）；
 *  3. 接口没有 SLA，缓存是最便宜的降级手段。
 *
 * 缓存读出来的报价一律标 `staleness`，让上层决定要不要提示人。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { enabled, requireSource } from './data-policy.ts';
import { join, resolve } from 'node:path';
import type { PriceQuote, PartMeta } from './types.ts';

export type CachedPart = {
  meta: PartMeta;
  quote: PriceQuote;
  /** 该快照写入时间（ISO） */
  cachedAt: string;
};

export type CacheOptions = {
  dir?: string;
  /** 超过该时长视为过期（毫秒），默认 24h */
  ttlMs?: number;
};

export class PartCache {
  readonly dir: string;
  readonly ttlMs: number;

  constructor(opts: CacheOptions = {}) {
    this.dir = resolve(opts.dir ?? join(homedir(), '.wish', 'partlib'));
    this.ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
  }

  private path(lcsc: string): string {
    return join(this.dir, `${lcsc}.json`);
  }

  has(lcsc: string): boolean {
    if (!this.allowed()) return false;
    return existsSync(this.path(lcsc));
  }

  private allowed() {
    return this.dir !== resolve(homedir(), '.wish', 'partlib') || enabled('catalog');
  }

  /** 读快照；不存在返回 null。超过 TTL 时 freshness 改为 stale，但仍返回数据。 */
  read(lcsc: string): CachedPart | null {
    if (!this.allowed()) return null;
    const p = this.path(lcsc);
    if (!existsSync(p)) return null;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as CachedPart;
      const age = Date.now() - new Date(raw.cachedAt).getTime();
      const stale = age > this.ttlMs;
      return {
        ...raw,
        quote: {
          ...raw.quote,
          freshness: raw.quote.freshness === 'manual' ? 'manual' : stale ? 'stale' : 'fresh',
        },
      };
    } catch {
      return null;
    }
  }

  write(lcsc: string, part: Omit<CachedPart, 'cachedAt'>): CachedPart {
    if (!this.allowed()) requireSource('catalog');
    mkdirSync(this.dir, { recursive: true });
    const record: CachedPart = { ...part, cachedAt: new Date().toISOString() };
    writeFileSync(this.path(lcsc), JSON.stringify(record, null, 2), 'utf-8');
    return record;
  }

  /** 快照年龄（毫秒）；不存在返回 null */
  ageMs(lcsc: string): number | null {
    if (!this.allowed()) return null;
    const p = this.path(lcsc);
    if (!existsSync(p)) return null;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as CachedPart;
      return Date.now() - new Date(raw.cachedAt).getTime();
    } catch {
      return null;
    }
  }
}
