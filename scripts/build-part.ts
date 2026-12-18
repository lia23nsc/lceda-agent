/**
 * 从嘉立创官方库构建器件（三件套：SYMBOL + FOOTPRINT + DEVICE）。
 *
 * 用法：
 *   node scripts/build-part.ts C82942
 *   node scripts/build-part.ts C82942 C17414 --out parts/
 *
 * 数据源只有一条：GET https://easyeda.com/api/products/{C码}/components
 * 不读任何本地工程文件。
 *
 * 单位：标准格式为 0.01 inch；eprj3 的 SCH 族同样是 0.01 inch（1:1），
 * 但 FOOTPRINT/PAD 是 mil（×10）——由对应 emitter 各自处理。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProjectFile } from '../src/lib/eprj3/doc.ts';
import { clientId, stableId } from '../src/lib/eprj3/ids.ts';
import { validateSourceFile, formatDiagnostics, type Diagnostic } from '../src/lib/eprj3/validate.ts';
import {
  parseSymbolShape,
  parseFootprintShape,
  type ShapeEllipse,
  type ShapePin,
  type ShapeRect,
  type ShapePad,
  type ShapePoly,
  type ShapeTrack,
  type ShapeCircle,
} from '../src/lib/shape/parser.ts';
import { emitSymbolFromShape } from '../src/lib/shape/symbol.ts';
import { emitFootprintFromShape } from '../src/lib/shape/footprint.ts';
import { emitDevice } from '../src/lib/shape/device.ts';
import { fetchPartSource } from '../src/lib/partlib/build.ts';
import { requireSource } from '../src/lib/partlib/data-policy.ts';

const argv = process.argv.slice(2);
const codes = argv.filter((a) => /^C\d+$/i.test(a));
const outIdx = argv.indexOf('--out');
const outDir = resolve(outIdx >= 0 ? (argv[outIdx + 1] ?? 'parts') : 'parts');

if (codes.length === 0) {
  console.error('用法: node scripts/build-part.ts <C码...> [--out parts/]');
  process.exit(2);
}

function report(label: string, path: string): { ok: boolean; diags: Diagnostic[] } {
  const r = validateSourceFile(path);
  console.log(`  ${label}: ${r.summary.error} error / ${r.summary.warning} warning / ${r.summary.info} info`);
  if (!r.ok) console.log(formatDiagnostics(r.diagnostics.slice(0, 6)));
  return { ok: r.ok, diags: r.diagnostics };
}

async function buildOne(code: string): Promise<boolean> {
  const src = await fetchPartSource(code, { timeoutMs: 25_000 });
  const projectId = `part-${code}`;
  const symbolUuid = stableId(`symbol/${code}`);
  const footprintUuid = stableId(`footprint/${code}`);
  const deviceUuid = stableId(`device/${code}`);

  console.log(`\n▶ ${code} ${src.meta.mpn}`);
  console.log(`  封装 ${src.meta.package}   库别 ${src.meta.partClass}`);
  console.log(`  符号 ${src.symbol.pins.length} 引脚 / 封装 ${src.footprint.items.filter((i) => i.kind === 'pad').length} 焊盘`);

  const file = new ProjectFile(clientId(), 1700000000000);

  // 1. SYMBOL
  file.doc('SYMBOL', symbolUuid, (d) => {
    emitSymbolFromShape(
      d,
      {
        key: code,
        title: src.meta.mpn || code,
        description: '',
        bbox: src.symbol.bbox,
        pins: src.symbol.pins,
        rects: src.symbol.rects,
        ellipses: src.symbol.ellipses,
      },
      projectId,
    );
  });

  // 2. FOOTPRINT
  const fpBBox = src.footprint.bbox;
  const pads = src.footprint.items.filter((i): i is ShapePad => i.kind === 'pad');
  const polys = src.footprint.items.filter((i): i is ShapePoly => i.kind === 'poly');
  const tracks = src.footprint.items.filter((i): i is ShapeTrack => i.kind === 'track');
  const circles = src.footprint.items.filter((i): i is ShapeCircle => i.kind === 'circle');

  if (pads.length === 0) {
    console.log('  ⚠ 该器件没有焊盘，跳过 FOOTPRINT');
  }
  let fpSkipped: string[] = [];
  file.doc('FOOTPRINT', footprintUuid, (d) => {
    const info = emitFootprintFromShape(
      d,
      {
        key: code,
        title: src.meta.package || code,
        description: '',
        origin: { x: fpBBox.x + fpBBox.width / 2, y: fpBBox.y + fpBBox.height / 2 },
        pads,
        polys,
        tracks,
        circles,
      },
      projectId,
    );
    fpSkipped = info.skipped;
  });

  // 3. DEVICE（把图形与焊盘绑起来）
  file.doc('DEVICE', deviceUuid, (d) => {
    emitDevice(d, {
      key: code,
      title: src.meta.mpn || code,
      symbolUuid,
      footprintUuid,
      meta: src.meta,
    });
  });

  mkdirSync(outDir, { recursive: true });
  const triadPath = join(outDir, `${code}.part.eprj3`);
  writeFileSync(triadPath, file.text(), 'utf-8');
  console.log(`  三件套 ${file.lineCount} 条记录 → ${triadPath}`);

  const triad = report('校验', triadPath);

  if (fpSkipped.length) {
    const uniq = [...new Set(fpSkipped)];
    for (const s of uniq.slice(0, 3)) console.log(`    · 跳过 ${s}`);
  }
  if (src.warnings.length) {
    const byReason: Record<string, number> = {};
    for (const w of src.warnings) byReason[w.reason] = (byReason[w.reason] ?? 0) + 1;
    for (const [k, v] of Object.entries(byReason)) console.log(`    ⚠ ${k} ×${v}`);
  }

  return triad.ok;
}

async function main(): Promise<void> {
  requireSource('easyeda');
  requireSource('local-parts');
  let ok = 0;
  let fail = 0;
  for (const code of codes) {
    try {
      if (await buildOne(code)) ok++;
      else fail++;
    } catch (err) {
      console.error(`\n✘ ${code}: ${(err as Error).message}`);
      fail++;
    }
  }
  console.log(`\n合计：成功 ${ok}，失败 ${fail}`);
  process.exitCode = fail === 0 ? 0 : 1;
}

main();
