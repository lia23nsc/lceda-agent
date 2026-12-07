/**
 * 手工价格表导入（立创商城国内价的主力通道）。
 *
 * 为什么需要它：立创商城（szlcsc）的国内阶梯价有 ACL 保护，
 * 匿名 HTTP 与 headless 渲染都拿不到（实测，见 docs/11-价格同步.md）。
 * 因此「用户从商城页面/报价单导入」是当前唯一能拿到**真实 CNY 阶梯**的可靠通道。
 *
 * 支持两种输入：
 *  1. CSV：lcsc,qty,unitPrice,currency（表头可有可无，金额可带 ¥/$ 前缀）
 *  2. JSON：{ "C8734": { "currency": "CNY", "stock": 16885, "tiers": [[1, 14.18], [250, 5.51]] } }
 *
 * 设计原则：宁可报错也不猜。解析不出币种就拒绝，绝不默认 CNY。
 */

import { readFileSync } from 'node:fs';
import type { Currency, PriceQuote, PriceTier } from './types.ts';
import { checkTierMonotonic } from './types.ts';

export type ManualParseResult = {
  quotes: Map<string, PriceQuote>;
  errors: string[];
};

function detectCurrency(raw: string): Currency | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.includes('¥') || s.includes('￥') || /cny|rmb|元/i.test(s)) return 'CNY';
  if (s.includes('$') || /usd|美元/i.test(s)) return 'USD';
  const t = s.replace(/[¥￥$]/g, '').trim();
  if (!t) return null;
  return null;
}

function parseAmount(raw: string): number | null {
  const t = raw.replace(/[¥￥$\s]/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** 解析 CSV 文本 */
export function parseManualCsv(text: string, defaultCurrency?: Currency): ManualParseResult {
  const errors: string[] = [];
  const byLcsc = new Map<string, { tiers: PriceTier[]; currency: Currency | null; stock?: number }>();

  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cells = line.split(',').map((c) => c.trim());
    // 表头识别
    if (i === 0 && /lcsc|物料编码|C码/i.test(cells[0] ?? '') && /qty|数量/i.test(cells[1] ?? '')) {
      continue;
    }
    if (cells.length < 3) {
      errors.push(`第 ${i + 1} 行字段不足：${line}`);
      continue;
    }
    const [lcsc, qtyRaw, priceRaw, curRaw, stockRaw] = cells;
    if (!/^C\d+$/i.test(lcsc ?? '')) {
      errors.push(`第 ${i + 1} 行 C 码非法：${lcsc}`);
      continue;
    }
    const qty = Number(qtyRaw);
    if (!Number.isFinite(qty) || qty <= 0) {
      errors.push(`第 ${i + 1} 行数量非法：${qtyRaw}`);
      continue;
    }
    const amount = parseAmount(priceRaw ?? '');
    if (amount === null) {
      errors.push(`第 ${i + 1} 行金额非法：${priceRaw}`);
      continue;
    }
    const cur = (curRaw ? detectCurrency(curRaw) : null) ?? defaultCurrency ?? null;
    const key = lcsc!.toUpperCase();
    const entry = byLcsc.get(key) ?? { tiers: [], currency: cur };
    if (cur && entry.currency && cur !== entry.currency) {
      errors.push(`第 ${i + 1} 行币种与同料号其他行冲突：${cur} vs ${entry.currency}`);
      continue;
    }
    if (cur) entry.currency = cur;
    entry.tiers.push({ qty, unit: { amount, currency: cur ?? 'CNY' } });
    if (stockRaw) {
      const s = Number(stockRaw);
      if (Number.isFinite(s)) entry.stock = s;
    }
    byLcsc.set(key, entry);
  }

  const quotes = new Map<string, PriceQuote>();
  const now = new Date().toISOString();
  for (const [lcsc, entry] of byLcsc) {
    if (!entry.currency) {
      errors.push(`${lcsc} 未能确定币种，已拒绝（请显式给出 CNY 或 USD）`);
      continue;
    }
    const tiers = entry.tiers.map((t) => ({ qty: t.qty, unit: { ...t.unit, currency: entry.currency! } }));
    const warnings = checkTierMonotonic(tiers);
    quotes.set(lcsc, {
      lcsc,
      region: entry.currency === 'CNY' ? 'cn' : 'intl',
      currency: entry.currency,
      tiers,
      moq: tiers.length ? Math.min(...tiers.map((t) => t.qty)) : 1,
      stock: entry.stock ?? 0,
      source: 'manual-csv',
      fetchedAt: now,
      freshness: 'manual',
      warnings,
    });
  }

  return { quotes, errors };
}

/** 解析 JSON 形式的手工价格表 */
export function parseManualJson(text: string): ManualParseResult {
  const errors: string[] = [];
  const quotes = new Map<string, PriceQuote>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { quotes, errors: [`JSON 解析失败：${(err as Error).message}`] };
  }
  if (!parsed || typeof parsed !== 'object') return { quotes, errors: ['顶层必须是对象'] };

  const now = new Date().toISOString();
  for (const [lcsc, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^C\d+$/i.test(lcsc)) {
      errors.push(`C 码非法：${lcsc}`);
      continue;
    }
    const rec = raw as { currency?: string; stock?: number; tiers?: Array<[number, number]> };
    const currency = detectCurrency(rec.currency ?? '');
    if (!currency) {
      errors.push(`${lcsc} 缺少或无法识别 currency（必须显式 CNY / USD）`);
      continue;
    }
    if (!Array.isArray(rec.tiers) || rec.tiers.length === 0) {
      errors.push(`${lcsc} 缺少 tiers`);
      continue;
    }
    const tiers: PriceTier[] = [];
    for (const row of rec.tiers) {
      if (!Array.isArray(row) || row.length < 2) {
        errors.push(`${lcsc} 的 tiers 行非法：${JSON.stringify(row)}`);
        continue;
      }
      const qty = Number(row[0]);
      const amount = Number(row[1]);
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(amount)) {
        errors.push(`${lcsc} 的 tiers 行数值非法：${JSON.stringify(row)}`);
        continue;
      }
      tiers.push({ qty, unit: { amount, currency } });
    }
    quotes.set(lcsc.toUpperCase(), {
      lcsc: lcsc.toUpperCase(),
      region: currency === 'CNY' ? 'cn' : 'intl',
      currency,
      tiers,
      moq: tiers.length ? Math.min(...tiers.map((t) => t.qty)) : 1,
      stock: Number(rec.stock ?? 0),
      source: 'manual-json',
      fetchedAt: now,
      freshness: 'manual',
      warnings: checkTierMonotonic(tiers),
    });
  }
  return { quotes, errors };
}

/** 从文件加载（按扩展名分派） */
export function loadManualFile(path: string, defaultCurrency?: Currency): ManualParseResult {
  const text = readFileSync(path, 'utf-8');
  return path.toLowerCase().endsWith('.json')
    ? parseManualJson(text)
    : parseManualCsv(text, defaultCurrency);
}
