/**
 * 补足"常用件库"：基础库只有 351 个被动件，没有 MCU、连接器、接口芯片。
 * 这里按功能类别从 LCSC 搜索，筛出高库存的常用件，补进候选池。
 *
 * 与基础库的区别：
 *  · 基础库 = 官方定义的有界集（免上料费），权威；
 *  · 常用件库 = 我们按需求筛的"够用且好买"，用来补 MCU/接口这类缺口。
 *
 * 用法：
 *   node scripts/build-common-library.ts
 *   node scripts/build-common-library.ts --min-stock 5000
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LcscClient, hitToQuote } from '../src/lib/partlib/lcsc.ts';
import { requireSource } from '../src/lib/partlib/data-policy.ts';
import type { PriceTier } from '../src/lib/partlib/types.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'library', 'common-parts.json');

const argv = process.argv.slice(2);
const minStockIdx = argv.indexOf('--min-stock');
const MIN_STOCK = minStockIdx >= 0 ? Number(argv[minStockIdx + 1]) : 2000;

type Category = {
  id: string;
  label: string;
  /** 搜索关键词（会逐个搜，取并集） */
  queries: string[];
  /** 每类最多保留几个 */
  limit: number;
  /** 封装白名单（避免选到插件/大封装） */
  packageAllow?: RegExp;
};

const CATEGORIES: Category[] = [
  {
    id: 'mcu',
    label: '微控制器',
    queries: ['STM32F103C8T6', 'STM32G030', 'ESP32-C3', 'GD32F103', 'CH32V003', 'STM32F030'],
    limit: 10,
    packageAllow: /LQFP|QFN|TSSOP|SOP/i,
  },
  {
    id: 'ldo',
    label: '线性稳压器',
    queries: ['AMS1117-3.3', 'ME6211C33', 'TLV75533', 'XC6206P332', 'SE8533'],
    limit: 8,
  },
  {
    id: 'dcdc',
    label: '开关电源',
    queries: ['MP1584', 'TPS5430', 'MT3608', 'SY8089'],
    limit: 6,
  },
  {
    id: 'usb',
    label: 'USB 接口',
    queries: ['TYPE-C 16P SMD', 'CH340C', 'CH340E'],
    limit: 8,
  },
  {
    id: 'led',
    label: '发光二极管',
    queries: ['0805 红色 LED', '0603 蓝色 LED', 'WS2812B'],
    limit: 6,
  },
  {
    id: 'connector',
    label: '连接器',
    queries: ['XH2.54 2P', 'PH2.0 2P', '排针 2.54 单排'],
    limit: 6,
  },
  {
    id: 'crystal',
    label: '晶振',
    queries: ['8MHz 贴片晶振', '32.768kHz 贴片'],
    limit: 4,
  },
  {
    id: 'mosfet',
    label: 'MOSFET',
    queries: ['SI2301', 'AO3400', 'AO3401'],
    limit: 6,
  },
  {
    id: 'esd',
    label: 'ESD 保护',
    queries: ['USBLC6-2SC6', 'ESD9B5.0ST5G', 'SRV05-4'],
    limit: 4,
  },
];

type RawHit = Awaited<ReturnType<LcscClient['search']>>[number];

type CommonPart = {
  lcsc: string;
  model: string;
  brand: string;
  package: string;
  stock: number;
  /** 属于哪个功能类别 */
  category: string;
  /** 用于选型时给模型看的简短描述 */
  description: string;
  tiers: PriceTier[];
};

function describe(h: RawHit): string {
  const first = h.tiers[0]?.unit.amount;
  return `${h.package} ${first !== undefined ? `$${first}` : ''}`.trim();
}

async function main(): Promise<void> {
  requireSource('easyeda');
  requireSource('catalog');
  const client = new LcscClient({ minIntervalMs: 1200, retries: 3 });
  const byLcsc = new Map<string, CommonPart>();
  const failed: Array<{ query: string; error: string }> = [];

  for (const cat of CATEGORIES) {
    const collected: RawHit[] = [];
    for (const q of cat.queries) {
      try {
        const hits = await client.search(q, { pageSize: 12 });
        collected.push(...hits);
      } catch (err) {
        failed.push({ query: q, error: (err as Error).message });
      }
      await new Promise((r) => setTimeout(r, 900));
    }

    const filtered = collected
      .filter((h) => h.stock >= MIN_STOCK)
      .filter((h) => !cat.packageAllow || cat.packageAllow.test(h.package))
      .filter((h) => h.tiers.length > 0);

    // 按库存降序，同类同型号去重
    filtered.sort((a, b) => b.stock - a.stock);
    const seenModel = new Set<string>();
    let taken = 0;

    for (const h of filtered) {
      if (taken >= cat.limit) break;
      const key = h.lcsc.toUpperCase();
      if (byLcsc.has(key)) continue;
      if (seenModel.has(h.mpn)) continue;
      seenModel.add(h.mpn);
      byLcsc.set(key, {
        lcsc: key,
        model: h.mpn,
        brand: h.manufacturer,
        package: h.package,
        stock: h.stock,
        category: cat.id,
        description: describe(h),
        tiers: h.tiers.map((t) => ({ qty: t.qty, unit: { ...t.unit } })),
      });
      taken++;
    }

    console.log(`  ${cat.label.padEnd(10)} 采到 ${collected.length} 个 → 保留 ${taken} 个`);
  }

  const parts = [...byLcsc.values()].sort(
    (a, b) => a.category.localeCompare(b.category) || b.stock - a.stock,
  );

  mkdirSync(join(ROOT, 'library'), { recursive: true });
  writeFileSync(
    OUT,
    JSON.stringify(
      {
        source: 'easyeda.com/api/eda/product/list（按功能类别筛选）',
        fetchedAt: new Date().toISOString(),
        note: '常用件库：补基础库缺的 MCU/接口/连接器等。与官方基础库（免上料费）不同，这些多为扩展库。',
        minStock: MIN_STOCK,
        total: parts.length,
        categories: CATEGORIES.map((c) => ({ id: c.id, label: c.label })),
        parts,
      },
      null,
      2,
    ),
    'utf-8',
  );

  const byCat: Record<string, number> = {};
  for (const p of parts) byCat[p.category] = (byCat[p.category] ?? 0) + 1;

  console.log(`\n✔ 常用件库 ${parts.length} 个 → ${OUT}`);
  console.log('分类:', Object.entries(byCat).map(([k, v]) => `${k}×${v}`).join('  '));
  if (failed.length) {
    console.log(`⚠ ${failed.length} 个查询失败：`);
    for (const f of failed.slice(0, 5)) console.log(`   ${f.query}: ${f.error}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
