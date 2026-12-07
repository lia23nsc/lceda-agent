/**
 * CI 门禁：所有生成物在合并前必须过这三关。
 *
 *  1. 类型检查（tsc --noEmit）
 *  2. 单测
 *  3. 所有 projects/*\/out/*.eprj3 过官方校验器，且 warning 也为 0
 *
 * 设计取舍：官方校验器把跨文档引用降级为 info，永不导致 ok:false，
 * 所以这里额外断言 summary.warning === 0，避免"绿着但有问题"。
 */

import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateSourceFile } from '../src/lib/eprj3/validate.ts';

const ROOT = resolve(import.meta.dirname, '..');

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe' });
    return { ok: true, out };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

let failed = 0;

// 1. 类型检查（未安装 typescript 时跳过，不阻塞主流程）
console.log('▶ 类型检查');
const hasTsc = run('npx', ['--no-install', 'tsc', '--version']).ok;
if (!hasTsc) {
  console.log('  - 跳过（tsc 未安装；npm i -D typescript 后可启用）');
} else {
  const tsc = run('npx', ['--no-install', 'tsc', '--noEmit']);
  if (tsc.ok) console.log('  ✔ 通过');
  else {
    console.log('  ✘ 失败\n' + tsc.out);
    failed++;
  }
}

// 2. 单测（显式列文件，避免 node --test 把目录当模块解析）
console.log('▶ 单测');
const testFiles = globSync('tests/**/*.test.ts', { cwd: ROOT });
if (testFiles.length === 0) {
  console.log('  - 没有测试文件');
} else {
  const test = run(process.execPath, ['--test', ...testFiles]);
  if (test.ok) console.log(`  ✔ 通过（${testFiles.length} 个文件）`);
  else {
    console.log('  ✘ 失败\n' + test.out);
    failed++;
  }
}

// 3. 格式门禁
console.log('▶ eprj3 格式门禁');
const files = globSync('projects/*/out/*.eprj3', { cwd: ROOT });
if (files.length === 0) {
  console.log('  - 没有待检文件');
}
for (const rel of files) {
  const report = validateSourceFile(resolve(ROOT, rel));
  const clean = report.ok && report.summary.warning === 0;
  console.log(
    `  ${clean ? '✔' : '✘'} ${rel}  error=${report.summary.error} warning=${report.summary.warning}`,
  );
  if (!clean) {
    failed++;
    for (const d of report.diagnostics) {
      console.log(`     [${d.code}] ${d.message}`);
    }
  }
}

console.log(failed === 0 ? '\n全部通过。' : `\n${failed} 项失败。`);
process.exit(failed === 0 ? 0 : 1);
