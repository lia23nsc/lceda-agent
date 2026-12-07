/**
 * M0 可行性闸门：生成最小可校验工程，并调用官方校验器判定。
 *
 * 判定标准：官方 validate-source.js 返回 ok:true（0 error）。
 * 这一步通过，才证明「Agent 直接产出可编辑工程源文件」这条路成立。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ProjectFile } from '../src/lib/eprj3/doc.ts';
import { clientId, stableId } from '../src/lib/eprj3/ids.ts';
import { emitComponent, emitSymbol, emitWire, type SymbolDef } from '../src/kernel/emitter/sch.ts';
import { formatDiagnostics, validateSourceFile } from '../src/lib/eprj3/validate.ts';

const PROJECT_ID = 'demo-minimal';
const OUT = resolve(import.meta.dirname, '../projects', PROJECT_ID, 'out', 'demo.eprj3');
const SHEET_KEY = `sheet/${PROJECT_ID}/1`;

/**
 * 可复现性：产物里唯一的非确定来源是 updateTime。
 * 设 WISH_FIXED_TIME 即可让同一输入产出字节一致的工程文件——
 * 这是"同 seed 重放一致"承诺的基础，也是 repro-check 的判定依据。
 */
const FIXED_TIME = (() => {
  const raw = process.env.WISH_FIXED_TIME;
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`WISH_FIXED_TIME 非法：${raw}`);
  return n;
})();
const QUIET = process.argv.includes('--quiet');

/** 最小的一个两引脚器件：LED */
const LED: SymbolDef = {
  key: 'led-0805',
  title: 'LED-0805',
  description: 'Generic 0805 LED',
  body: { x1: -1.27, y1: -1.27, x2: 1.27, y2: 1.27 },
  pins: [
    { number: '1', name: 'A', type: 'PASSIVE', x: -3.81, y: 0, modelRotation: 180 },
    { number: '2', name: 'K', type: 'PASSIVE', x: 3.81, y: 0, modelRotation: 0 },
  ],
};

function main(): void {
  const client = clientId();
  const boardUuid = stableId(`board/${PROJECT_ID}`);
  const schUuid = stableId(`sch/${PROJECT_ID}`);
  const sheetUuid = stableId(`sheet/${PROJECT_ID}/1`);
  const symbolUuid = stableId(`symbol/${LED.key}`);

  const file = new ProjectFile(client, FIXED_TIME);

  // 1) 符号文档（器件三件套之一，必须内嵌）
  let partId = '';
  file.doc('SYMBOL', symbolUuid, (d) => {
    partId = emitSymbol(d, LED, symbolUuid, PROJECT_ID).partId;
  });

  // 2) 原理图页：元件实例 + 导线
  file.doc('SCH_PAGE', sheetUuid, (d) => {
    d.meta({ schematic: schUuid, title: 'Page 1', source: '', zIndex: 0 });
    d.canvas({ originX: 0, originY: 0 });

    emitComponent(d, SHEET_KEY, partId, symbolUuid, LED.title, { refdes: 'D1', x: 50, y: -50 });

    // 引脚 A 的连接点：-(3.81) 相对元件原点
    emitWire(d, SHEET_KEY, 'LED_A', 0, [
      { x: 50 - 3.81, y: -50 },
      { x: 40, y: -50 },
      { x: 40, y: -58 },
    ]);
  });

  // 3) 原理图文档（页的容器）
  file.doc('SCH', schUuid, (d) => {
    d.meta({ board: boardUuid, title: 'Schematic', source: '', zIndex: 0 });
  });

  // 4) 板子文档
  file.doc('BOARD', boardUuid, (d) => {
    d.meta({ title: 'Demo Board', zIndex: 0 });
  });

  const text = file.text();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, text, 'utf-8');

  if (QUIET) return;

  console.log(`工程已写出: ${OUT}`);
  console.log(`  ${file.lineCount} 条记录, ${Buffer.byteLength(text)} 字节`);

  const report = validateSourceFile(OUT);
  console.log(
    `\n官方校验: ok=${report.ok}  error=${report.summary.error} warning=${report.summary.warning} info=${report.summary.info}`,
  );
  console.log(formatDiagnostics(report.diagnostics));
  if (!report.ok) process.exitCode = 1;
}

main();
