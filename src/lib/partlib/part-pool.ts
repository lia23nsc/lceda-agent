/**
 * 统一器件池：把「官方基础库」与「常用件库」合成一个候选池。
 *
 * 两者定位不同：
 *  · 基础库（351）：官方有界集，免 SMT 上料费，权威；
 *  · 常用件库（~50+）：按需求筛的高库存件，补 MCU/接口/连接器这类缺口。
 *
 * 选型时合成一个池子给模型看；但**是否基础库**要保留下来，
 * 因为它是成本模型的硬输入（免上料费）。
 */

import { loadBaseLibrary, type BasePart } from './base-lib.ts';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PriceTier } from './types.ts';

export type PartSource = 'base' | 'common';

export type PooledPart = {
  lcsc: string;
  model: string;
  name: string;
  brand: string;
  package: string;
  stock: number;
  /** 功能类别（基础库用官方分类，常用件库用我们的类别） */
  category: string;
  description: string;
  tiers: PriceTier[];
  source: PartSource;
  /** 免上料费（只有基础库为 true） */
  freeLoading: boolean;
};

import { enabled } from './data-policy.ts';
const COMMON_PATH = resolve(import.meta.dirname, '../../../library/common-parts.json');

type CommonFile = {
  total: number;
  parts: Array<{
    lcsc: string;
    model: string;
    brand: string;
    package: string;
    stock: number;
    category: string;
    description: string;
    tiers: PriceTier[];
  }>;
};

/** 基础库分类 → 我们统一的功能类别 */
function mapBaseCategory(cat: string): string {
  const c = cat.toLowerCase();
  if (c.includes('resistor')) return 'resistor';
  if (c.includes('mlcc') || c.includes('capacitor')) return 'capacitor';
  if (c.includes('regulators - linear') || c.includes('ldo')) return 'ldo';
  if (c.includes('dc dc') || c.includes('dc-dc')) return 'dcdc';
  if (c.includes('led')) return 'led';
  if (c.includes('crystal')) return 'crystal';
  if (c.includes('mosfet')) return 'mosfet';
  if (c.includes('bipolar') || c.includes('transistor')) return 'bjt';
  if (c.includes('diode') || c.includes('schottky')) return 'diode';
  if (c.includes('ferrite')) return 'ferrite';
  return 'other';
}

export function loadCommonParts(path = COMMON_PATH): CommonFile | null {
  if (resolve(path) === COMMON_PATH && !enabled('catalog')) return null;
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as CommonFile;
  } catch {
    return null;
  }
}

/** 加载合并后的器件池 */
export function loadPool(opts: { includeCommon?: boolean } = {}): PooledPart[] {
  const pool: PooledPart[] = [];
  const seen = new Set<string>();

  const base = loadBaseLibrary();
  if (base) {
    for (const p of base.parts) {
      if (seen.has(p.lcsc.toUpperCase())) continue;
      seen.add(p.lcsc.toUpperCase());
      pool.push({
        lcsc: p.lcsc,
        model: p.model,
        name: p.name,
        brand: p.brand,
        package: p.package,
        stock: p.stock,
        category: mapBaseCategory(p.category),
        description: `${p.package} ${p.name}`.trim(),
        tiers: p.tiers,
        source: 'base',
        freeLoading: true,
      });
    }
  }

  if (opts.includeCommon !== false) {
    const common = loadCommonParts();
    if (common) {
      for (const p of common.parts) {
        const key = p.lcsc.toUpperCase();
        if (seen.has(key)) continue;
        seen.add(key);
        pool.push({
          lcsc: key,
          model: p.model,
          name: p.model,
          brand: p.brand,
          package: p.package,
          stock: p.stock,
          category: p.category,
          description: p.description,
          tiers: p.tiers,
          source: 'common',
          freeLoading: false,
        });
      }
    }
  }

  return pool;
}

/** 按功能类别分组统计 */
export function poolStats(pool: PooledPart[]): Array<{ category: string; count: number; baseCount: number }> {
  const m = new Map<string, { count: number; baseCount: number }>();
  for (const p of pool) {
    const e = m.get(p.category) ?? { count: 0, baseCount: 0 };
    e.count++;
    if (p.source === 'base') e.baseCount++;
    m.set(p.category, e);
  }
  return [...m.entries()]
    .map(([category, v]) => ({ category, ...v }))
    .sort((a, b) => b.count - a.count);
}

/** 生成给模型看的候选摘要（按类别，限制每类条数） */
export function buildPoolDigest(pool: PooledPart[], maxPerCategory = 8): string {
  const byCat = new Map<string, PooledPart[]>();
  for (const p of pool) {
    const arr = byCat.get(p.category) ?? [];
    if (arr.length < maxPerCategory) arr.push(p);
    byCat.set(p.category, arr);
  }
  const lines: string[] = [];
  for (const [cat, parts] of [...byCat.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const total = pool.filter((x) => x.category === cat).length;
    const items = parts
      .map((p) => `${p.lcsc}(${p.package}/${p.model || p.name}${p.source === 'base' ? '/基础库' : ''})`)
      .join(' ');
    lines.push(`- ${cat}（共 ${total}）: ${items}`);
  }
  return lines.join('\n');
}

export type { BasePart };
