/**
 * 第一层器件库：立创基础库（全量 351 个，离线可用）。
 *
 * 为什么单独一层（见 README「三层器件库」）：
 *  · 有界：实测 351 个，一次拉完永不追加；
 *  · 免费：基础库器件免 SMT 上料费，直接影响成本模型；
 *  · 随仓目录默认不启用，重分发需单独确认授权。
 *
 * 扩展库（733 万）不在这里，走按需拉取 + 工程内冻结。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PriceTier } from './types.ts';
import { unitPriceAt } from './types.ts';
import { enabled } from './data-policy.ts';

export type BasePart = {
  lcsc: string;
  model: string;
  name: string;
  brand: string;
  category: string;
  package: string;
  stock: number;
  moq: number;
  reelQty?: number;
  datasheet?: string;
  alternatives?: string[];
  attributes: Record<string, string>;
  tiers: PriceTier[];
};

export type BaseLibrary = {
  source: string;
  fetchedAt: string;
  total: number;
  parts: BasePart[];
};

const DEFAULT_PATH = resolve(import.meta.dirname, '../../../library/base-parts.json');

export function loadBaseLibrary(path = DEFAULT_PATH): BaseLibrary | null {
  if (resolve(path) === DEFAULT_PATH && !enabled('catalog')) return null;
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as BaseLibrary;
  } catch {
    return null;
  }
}

/** 按分类关键词筛选（大小写不敏感，匹配 category 与 name） */
export function filterByCategory(lib: BaseLibrary, keyword: string): BasePart[] {
  const k = keyword.toLowerCase();
  return lib.parts.filter(
    (p) => p.category.toLowerCase().includes(k) || p.name.toLowerCase().includes(k),
  );
}

/** 按封装筛选（如 "0603"、"SOT-23"） */
export function filterByPackage(lib: BaseLibrary, pkg: string): BasePart[] {
  const k = pkg.toLowerCase();
  return lib.parts.filter((p) => p.package.toLowerCase().includes(k));
}

/** 是否是基础库器件（决定免不免上料费） */
export function isBasePart(lib: BaseLibrary, lcsc: string): boolean {
  return lib.parts.some((p) => p.lcsc.toUpperCase() === lcsc.toUpperCase());
}

export function findByCode(lib: BaseLibrary, lcsc: string): BasePart | null {
  return lib.parts.find((p) => p.lcsc.toUpperCase() === lcsc.toUpperCase()) ?? null;
}

/** 分类分布统计（做选型骨架设计时用） */
export function categoryStats(lib: BaseLibrary): Array<{ category: string; count: number }> {
  const m = new Map<string, number>();
  for (const p of lib.parts) m.set(p.category, (m.get(p.category) ?? 0) + 1);
  return [...m.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * 基础库覆盖度评估：给定需要的品类，看基础库有没有。
 * 这直接决定"能不能免上料费"，是成本模型的关键输入。
 */
export function coverage(lib: BaseLibrary, needed: string[]): Array<{ need: string; hits: number; enough: boolean }> {
  return needed.map((need) => {
    const hits = filterByCategory(lib, need).length;
    return { need, hits, enough: hits > 0 };
  });
}

/** 便宜的取法：按指定数量取单价（用于成本估算） */
export function priceAt(part: BasePart, qty: number): number | null {
  const u = unitPriceAt(part.tiers, qty);
  return u ? u.amount : null;
}

export { DEFAULT_PATH as BASE_LIBRARY_PATH };
export { join as _join };
