/**
 * 预建「第一层」器件库：立创基础库全量。
 *
 * 为什么只预建这一层（见 README 的「三层器件库」）：
 *  · 基础库是**有界集**（实测 351 个），一次拉完，永不追加；
 *  · 基础库器件免上料费，是成本模型的硬约束；
 *  · 数量小到可以离线全量携带，不构成可复现性风险。
 *
 * 扩展库（700 万+）一律走按需拉取，不进这里。
 *
 * 用法：
 *   node scripts/build-base-library.ts
 *   node scripts/build-base-library.ts --with-graphics   # 同时拉符号/封装并缓存
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fetchPartSource } from '../src/lib/partlib/build.ts';
import { PartCache } from '../src/lib/partlib/cache.ts';
import { requireSource } from '../src/lib/partlib/data-policy.ts';
import { hitToQuote } from '../src/lib/partlib/lcsc.ts';
import type { PriceTier } from '../src/lib/partlib/types.ts';

const ROOT = resolve(import.meta.dirname, '..');
const LIB_DIR = join(ROOT, 'library');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LIST_API = 'https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList';

const argv = process.argv.slice(2);
const WITH_GRAPHICS = argv.includes('--with-graphics');
const PAGE_SIZE = 100;

type RawPart = {
  componentId: number;
  componentCode?: string;
  componentModelEn?: string;
  componentName?: string;
  componentNameEn?: string;
  componentBrandEn?: string;
  componentTypeEn?: string;
  componentSpecificationEn?: string;
  lcscGoodsUrl?: string;
  stockCount?: number;
  minPurchaseNum?: number;
  leastPatchNumber?: number;
  encapsulationNumber?: number;
  dataManualUrl?: string;
  componentAlternativesCode?: string;
  attributes?: Array<{ attribute_name_en?: string; attribute_value_name?: string }>;
  componentPrices?: Array<{ startNumber: number; endNumber: number; productPrice: number }>;
};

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

function extractCode(p: RawPart): string | null {
  if (p.componentCode && /^C\d+$/.test(p.componentCode)) return p.componentCode;
  const m = /_(C\d+)\.html/.exec(p.lcscGoodsUrl ?? '');
  return m ? m[1]! : null;
}

async function fetchPage(page: number): Promise<{ total: number; list: RawPart[] }> {
  const res = await fetch(LIST_API, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ currentPage: page, pageSize: PAGE_SIZE, componentLibraryType: 'base' }),
  });
  if (!res.ok) throw new Error(`列表接口 HTTP ${res.status}`);
  const data = (await res.json()) as {
    code?: number;
    data?: { componentPageInfo?: { total?: number; list?: RawPart[] } };
  };
  if (data.code !== 200) throw new Error(`列表接口返回 code=${data.code}`);
  const info = data.data?.componentPageInfo;
  return { total: info?.total ?? 0, list: info?.list ?? [] };
}

async function main(): Promise<void> {
  requireSource('jlcpcb');
  requireSource('catalog');
  if (WITH_GRAPHICS) requireSource('easyeda');
  console.log('▶ 预建立创基础库（第一层）');
  const first = await fetchPage(1);
  const total = first.total;
  console.log(`  总数 ${total}，每页 ${PAGE_SIZE}`);

  const pages = Math.ceil(total / PAGE_SIZE);
  const raw: RawPart[] = [...first.list];
  for (let p = 2; p <= pages; p++) {
    await new Promise((r) => setTimeout(r, 900));
    const next = await fetchPage(p);
    raw.push(...next.list);
    console.log(`  第 ${p}/${pages} 页 → 累计 ${raw.length}`);
  }

  const seen = new Set<string>();
  const parts: BasePart[] = [];
  const failed: string[] = [];

  for (const p of raw) {
    const code = extractCode(p);
    if (!code) {
      failed.push(`componentId=${p.componentId}（无法解析 C 码）`);
      continue;
    }
    if (seen.has(code)) continue;
    seen.add(code);

    const attributes: Record<string, string> = {};
    for (const a of p.attributes ?? []) {
      if (a.attribute_name_en && a.attribute_value_name) attributes[a.attribute_name_en] = a.attribute_value_name;
    }

    const tiers: PriceTier[] = (p.componentPrices ?? [])
      .map((t) => ({
        qty: t.startNumber,
        unit: { amount: t.productPrice, currency: 'USD' as const },
      }))
      .sort((a, b) => a.qty - b.qty);

    parts.push({
      lcsc: code,
      model: p.componentModelEn ?? '',
      name: p.componentName ?? p.componentNameEn ?? '',
      brand: p.componentBrandEn ?? '',
      category: p.componentTypeEn ?? '',
      package: p.componentSpecificationEn ?? '',
      stock: p.stockCount ?? 0,
      moq: p.minPurchaseNum ?? 1,
      ...(p.encapsulationNumber ? { reelQty: p.encapsulationNumber } : {}),
      ...(p.dataManualUrl ? { datasheet: p.dataManualUrl } : {}),
      ...(p.componentAlternativesCode
        ? { alternatives: p.componentAlternativesCode.split(/[,;\s]+/).filter(Boolean) }
        : {}),
      attributes,
      tiers,
    });
  }

  parts.sort((a, b) => a.category.localeCompare(b.category) || a.lcsc.localeCompare(b.lcsc));

  mkdirSync(LIB_DIR, { recursive: true });
  const outPath = join(LIB_DIR, 'base-parts.json');
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        source: LIST_API,
        fetchedAt: new Date().toISOString(),
        note: '立创基础库全量（免上料费器件）。扩展库不在其中，按需拉取。价格币种 USD。',
        total: parts.length,
        parts,
      },
      null,
      2,
    ),
    'utf-8',
  );

  // 分类统计
  const byCat: Record<string, number> = {};
  for (const p of parts) byCat[p.category] = (byCat[p.category] ?? 0) + 1;

  console.log(`\n✔ 已写出 ${parts.length} 个基础库器件 → ${outPath}`);
  const size = JSON.stringify(parts).length;
  console.log(`  体积 ${(size / 1024).toFixed(1)} KB`);
  if (failed.length) console.log(`  ⚠ ${failed.length} 条无法解析: ${failed.slice(0, 3).join(', ')}`);

  console.log('\n▶ 分类 TOP10');
  for (const [k, v] of Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${k.padEnd(30)} ${v}`);
  }

  if (WITH_GRAPHICS) {
    console.log('\n▶ 拉取符号/封装并缓存');
    const cache = new PartCache();
    let ok = 0;
    let bad = 0;
    for (const [i, p] of parts.entries()) {
      try {
        await new Promise((r) => setTimeout(r, 700));
        const src = await fetchPartSource(p.lcsc, { timeoutMs: 25_000 });
        cache.write(p.lcsc, {
          meta: src.meta,
          quote: hitToQuote({
            lcsc: p.lcsc,
            mpn: p.model,
            manufacturer: p.brand,
            package: p.package,
            stock: p.stock,
            tiers: p.tiers,
            rawTiers: null,
          }),
        });
        ok++;
        if ((i + 1) % 20 === 0) console.log(`  ${i + 1}/${parts.length}（成功 ${ok}，失败 ${bad}）`);
      } catch {
        bad++;
      }
    }
    console.log(`  图形缓存完成：成功 ${ok}，失败 ${bad}`);
    console.log(`  缓存目录：${cache.dir}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
