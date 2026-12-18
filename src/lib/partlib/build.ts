/**
 * 从嘉立创官方库构建器件的完整源数据（符号 + 封装），供 emitter 使用。
 *
 * 数据来源只有一条：`GET https://easyeda.com/api/products/{C码}/components`
 * 不读任何本地工程文件。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { requireSource } from './data-policy.ts';
import { dirname, join } from 'node:path';
import type { PartMeta, PartClass } from './types.ts';
import {
  parseFootprintShape,
  parseSymbolShape,
  type ShapeEllipse,
  type ShapePin,
  type ShapeRect,
  type ShapeWarning,
  type Shaped,
} from '../shape/parser.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type PartSource = {
  meta: PartMeta;
  symbol: {
    bbox: { x: number; y: number; width: number; height: number };
    pins: ShapePin[];
    rects: ShapeRect[];
    ellipses: ShapeEllipse[];
  };
  footprint: {
    title: string;
    items: Shaped[];
    /** 封装自己的 BBox（画布绝对坐标），用于把焊盘平移到封装原点 */
    bbox: { x: number; y: number; width: number; height: number };
  };
  warnings: ShapeWarning[];
};

type ApiResult = {
  success?: boolean;
  result?: {
    uuid?: string;
    title?: string;
    lcsc?: { number?: string; price?: number; stock?: number; min?: number };
    dataStr?: {
      head?: { c_para?: Record<string, string> };
      BBox?: { x: number; y: number; width: number; height: number };
      shape?: string[];
    };
    packageDetail?: { title?: string; dataStr?: { shape?: string[]; BBox?: { x: number; y: number; width: number; height: number } } };
  };
};

function normalisePartClass(raw: unknown): PartClass {
  const s = String(raw ?? '');
  if (s.includes('基础库') || s === 'Basic Part' || s === 'Basic') return 'Basic';
  if (s.includes('扩展库') || s === 'Extended Part' || s === 'Extended') return 'Extended';
  return 'Unknown';
}

export type FetchOptions = {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 图形缓存目录；默认 ~/.wish/partlib/graphics */
  cacheDir?: string;
  /** 忽略缓存强制拉取 */
  force?: boolean;
  /** 缓存有效期（毫秒），默认 7 天 */
  ttlMs?: number;
};

const DEFAULT_TTL = 7 * 24 * 60 * 60 * 1000;

function graphicsCachePath(code: string, cacheDir?: string): string {
  const dir = cacheDir ?? join(homedir(), '.wish', 'partlib', 'graphics');
  return join(dir, `${code.toUpperCase()}.json`);
}

function readGraphicsCache(code: string, cacheDir?: string): { src: PartSource; at: string } | null {
  const p = graphicsCachePath(code, cacheDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as { src: PartSource; at: string };
  } catch {
    return null;
  }
}

function writeGraphicsCache(code: string, src: PartSource, cacheDir?: string): void {
  const p = graphicsCachePath(code, cacheDir);
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ src, at: new Date().toISOString() }, null, 0), 'utf-8');
  } catch {
    // 缓存写失败不影响主流程
  }
}

/** 拉取并解析一个器件（带本地图形缓存与失败降级） */
export async function fetchPartSource(code: string, opts: FetchOptions = {}): Promise<PartSource> {
  requireSource('easyeda');
  const ttl = opts.ttlMs ?? DEFAULT_TTL;

  if (!opts.force) {
    const cached = readGraphicsCache(code, opts.cacheDir);
    if (cached && Date.now() - new Date(cached.at).getTime() < ttl) {
      return { ...cached.src, warnings: [...cached.src.warnings, '来自本地缓存'] };
    }
  }

  try {
    const src = await fetchFromApi(code, opts);
    writeGraphicsCache(code, src, opts.cacheDir);
    return src;
  } catch (err) {
    const cached = readGraphicsCache(code, opts.cacheDir);
    if (cached) {
      return {
        ...cached.src,
        warnings: [...cached.src.warnings, `实时拉取失败（${(err as Error).message}），已回退到缓存`],
      };
    }
    throw err;
  }
}

async function fetchFromApi(code: string, opts: FetchOptions): Promise<PartSource> {
  const f = opts.fetchImpl ?? fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 20_000);
  let data: ApiResult;
  try {
    const res = await f(`https://easyeda.com/api/products/${encodeURIComponent(code)}/components`, {
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', Referer: 'https://easyeda.com/' },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (!text.trimStart().startsWith('{')) throw new Error('响应不是 JSON（可能被风控拦截）');
    data = JSON.parse(text) as ApiResult;
  } finally {
    clearTimeout(timer);
  }

  if (!data.success || !data.result) throw new Error(`接口未返回器件 ${code}`);
  const r = data.result;
  const cpara = r.dataStr?.head?.c_para ?? {};
  const bbox = r.dataStr?.BBox ?? { x: 0, y: 0, width: 100, height: 100 };

  const sym = parseSymbolShape(r.dataStr?.shape ?? []);
  const fp = parseFootprintShape(r.packageDetail?.dataStr?.shape ?? []);

  const pins = sym.items.filter((i): i is ShapePin => i.kind === 'pin');
  if (pins.length === 0) throw new Error(`器件 ${code} 的符号没有解析出任何引脚`);

  const meta: PartMeta = {
    lcsc: r.lcsc?.number ?? code,
    mpn: cpara['Manufacturer Part'] ?? r.title ?? code,
    manufacturer: cpara['Manufacturer'] ?? '',
    package: r.packageDetail?.title ?? cpara['package'] ?? '',
    partClass: normalisePartClass(cpara['JLCPCB Part Class']),
    ...(cpara['Datasheet'] ? { datasheetUrl: cpara['Datasheet'] } : {}),
  };

  return {
    meta,
    symbol: {
      bbox,
      pins,
      rects: sym.items.filter((i): i is ShapeRect => i.kind === 'rect'),
      ellipses: sym.items.filter((i): i is ShapeEllipse => i.kind === 'ellipse'),
    },
    footprint: {
      title: r.packageDetail?.title ?? '',
      items: fp.items,
      bbox: r.packageDetail?.dataStr?.BBox ?? { x: 0, y: 0, width: 0, height: 0 },
    },
    warnings: [...sym.warnings, ...fp.warnings],
  };
}
