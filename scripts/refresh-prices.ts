/**
 * 价格刷新 CLI（薄封装）。真正的逻辑在 src/lib/partlib/refresh.ts，
 * 因为同一套逻辑也被内置调度器使用——两处实现会漂移。
 *
 * 用法：
 *   node scripts/refresh-prices.ts
 *   node scripts/refresh-prices.ts --codes C8734,C82942
 *   node scripts/refresh-prices.ts --watchlist prices/watchlist.json --json
 */

import { join, resolve } from 'node:path';
import { loadWatchlist, refreshPrices } from '../src/lib/partlib/refresh.ts';
import { requireSource } from '../src/lib/partlib/data-policy.ts';

const ROOT = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  requireSource('easyeda');
  requireSource('catalog');
  const codesArg = flag('codes');
  const watchlistPath = resolve(ROOT, flag('watchlist') ?? join('prices', 'watchlist.json'));

  const codes = codesArg
    ? codesArg.split(',').map((c) => c.trim()).filter(Boolean)
    : loadWatchlist(watchlistPath);

  if (codes.length === 0) {
    console.log('没有可刷新的料号。用 --codes C8734 试跑，或先建立 prices/watchlist.json。');
    return;
  }

  const r = await refreshPrices({ codes, outputDir: join(ROOT, 'prices') });

  if (JSON_OUT) {
    console.log(JSON.stringify({ refreshedAt: r.at, ok: r.ok, changes: r.changes, failures: r.failed }, null, 2));
  } else {
    console.log(`▶ 刷新 ${r.requested} 个料号 → 成功 ${r.ok}，失败 ${r.failed.length}`);
    if (r.changes.length === 0) {
      console.log('  价格与库存均无变化。');
    } else {
      console.log(`  检测到 ${r.changes.length} 处变化：`);
      for (const c of r.changes) {
        const unit = c.field === 'stock' || c.field === 'moq' ? '' : ' USD';
        const pct = c.pct !== undefined ? ` (${c.pct > 0 ? '+' : ''}${c.pct}%)` : '';
        console.log(`    ${c.lcsc} ${c.field}: ${c.from}${unit} → ${c.to}${unit}${pct}`);
      }
      console.log('  变更日志: prices/changes.jsonl');
      console.log('  注意：价格变化不会自动改设计，需人工确认是否重算成本/换料。');
    }
    for (const f of r.failed) console.log(`  ✘ ${f.lcsc}: ${f.error}`);
  }

  process.exitCode = r.failed.length === r.requested ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
