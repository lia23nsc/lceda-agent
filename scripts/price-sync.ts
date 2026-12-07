/**
 * 价格同步 CLI：把「实时拉价 → 快照 → 折算 → 成本」这条链跑通并可验证。
 *
 * 用法：
 *   node scripts/price-sync.ts C8734 C12345
 *   node scripts/price-sync.ts --keyword STM32F103C8T6 --qty 100
 *   node scripts/price-sync.ts C8734 --manual prices.csv --to CNY
 *   WISH_USD_CNY=7.1 node scripts/price-sync.ts C8734 --to CNY
 */

import { existsSync } from 'node:fs';
import { PriceResolver, costBom, fxFromEnv, type ResolvedPrice } from '../src/lib/partlib/resolve.ts';
import { formatMoney, suggestBetterTier } from '../src/lib/partlib/types.ts';
import { LcscClient } from '../src/lib/partlib/lcsc.ts';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string): boolean => argv.includes(`--${name}`);

const codes = argv.filter((a) => /^C\d+$/i.test(a));
const keyword = flag('keyword');
const qty = Number(flag('qty') ?? '100');
const manualPath = flag('manual');
const to = (flag('to') ?? 'CNY') as 'CNY' | 'USD';

async function main(): Promise<void> {
  const client = new LcscClient();
  const fx = fxFromEnv();

  if (keyword) {
    console.log(`▶ 搜索 "${keyword}"`);
    const hits = await client.search(keyword, { pageSize: 6 });
    if (hits.length === 0) {
      console.log('  无结果');
      return;
    }
    for (const h of hits) {
      const t = h.tiers.map((x) => `${x.qty}:${x.unit.amount}`).join('  ');
      console.log(`  ${h.lcsc.padEnd(10)} ${h.mpn.padEnd(22)} ${h.package.padEnd(18)} 库存 ${String(h.stock).padStart(7)}  ${t} USD`);
    }
    console.log('');
  }

  if (codes.length === 0 && !keyword) {
    console.log('用法: node scripts/price-sync.ts <C码...> [--keyword <词>] [--qty N] [--manual <file>] [--to CNY|USD]');
    return;
  }
  if (codes.length === 0) return;

  const resolver = new PriceResolver({ online: true, fx });
  if (manualPath) {
    if (!existsSync(manualPath)) {
      console.error(`手工价格表不存在：${manualPath}`);
      process.exitCode = 2;
      return;
    }
    const errors = resolver.loadManual(manualPath, 'CNY');
    console.log(`▶ 载入手工价格表 ${manualPath}${errors.length ? `（${errors.length} 条解析问题）` : ''}`);
    for (const e of errors) console.log(`  ! ${e}`);
    console.log('');
  }

  console.log('▶ 解析报价');
  const resolved = new Map<string, ResolvedPrice>();
  for (const code of codes) {
    try {
      const r = await resolver.resolve(code);
      const converted = r.quote.currency === to ? r : resolver.convertQuote(r, to);
      resolved.set(code.toUpperCase(), converted);
      const q = converted.quote;
      console.log(`  ${code}  ${q.currency}  来源=${q.source}  新鲜度=${q.freshness}  库存=${q.stock}  MOQ=${q.moq}`);
      console.log(`    阶梯: ${q.tiers.map((t) => `${t.qty}→${t.unit.amount}`).join('  ')}`);
      for (const n of converted.notes) console.log(`    · ${n}`);
      for (const w of q.warnings) console.log(`    ⚠ ${w}`);
    } catch (err) {
      console.error(`  ✘ ${code}: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  }

  if (resolved.size > 0) {
    console.log(`\n▶ 按 ${qty} 件计价（币种 ${to}）`);
    try {
      const result = costBom(
        [...resolved.keys()].map((c) => ({ lcsc: c, refdes: [], qty })),
        resolved as never,
        to,
      );
      for (const l of result.lines) {
        console.log(`  ${l.lcsc.padEnd(10)} ${String(l.qty).padStart(5)} × ${formatMoney(l.unit).padEnd(12)} = ${formatMoney(l.line).padEnd(14)} [${l.source}/${l.freshness}]`);
        // 跳档建议：真实采购里「买 100 比买 250 还贵」很常见
        const p = resolved.get(l.lcsc.toUpperCase());
        if (p) {
          const s = suggestBetterTier(p.quote.tiers, l.qty);
          if (s) {
            const save = s.currentLineCost.amount - s.upsizedLineCost.amount;
            console.log(`    ↑ 建议买 ${s.recommendedQty} 件：总价 ${formatMoney(s.upsizedLineCost)}，比现在少 ${formatMoney({ amount: save, currency: l.line.currency })}`);
          }
        }
      }
      console.log(`  ${'合计'.padEnd(10)} ${formatMoney(result.materials)}`);
      if (result.missing.length) console.log(`  ⚠ 缺价：${result.missing.join(', ')}`);
    } catch (err) {
      console.error(`  ✘ 成本计算失败：${(err as Error).message}`);
      process.exitCode = 1;
    }
  }

  if (!fx && [...resolved.values()].some((r) => r.quote.currency === 'USD') && to === 'USD') {
    console.log('\n提示：国际站报价为 USD。若成本模型需要 CNY，请设置 WISH_USD_CNY，');
    console.log('      或用 --manual 导入立创商城的 CNY 价格表（推荐，更接近实际下单价）。');
  } else if (!fx) {
    console.log('\n提示：国际站报价为 USD，未配置汇率（WISH_USD_CNY）时无法折算。');
    console.log('      立创商城国内价（CNY）请用 --manual 导入，匿名接口拿不到（见 docs/11）。');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
