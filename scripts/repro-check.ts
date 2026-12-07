/**
 * 可复现性闸门：同一输入 + 同一 seed，两次生成的产物必须字节一致。
 *
 * 为什么单列一个脚本：这是所有验收的地基。如果产物不可复现，
 * 后面的"零 diff""审计""回归"全部失去意义——今天绿了明天红，没法判定。
 *
 * 用法：
 *   node scripts/repro-check.ts
 *   node scripts/repro-check.ts --out projects/demo-minimal/out/demo.eprj3
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const GEN = resolve(ROOT, 'scripts/m0-minimal.ts');
const OUT = resolve(ROOT, 'projects/demo-minimal/out/demo.eprj3');
const FIXED_TIME = '1700000000000';

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function generate(): { sha: string; bytes: number } {
  execFileSync(process.execPath, [GEN, '--quiet'], {
    cwd: ROOT,
    env: { ...process.env, WISH_FIXED_TIME: FIXED_TIME },
    stdio: 'pipe',
  });
  const buf = readFileSync(OUT);
  return { sha: sha256(buf), bytes: buf.length };
}

const a = generate();
const b = generate();
const same = a.sha === b.sha;

console.log('▶ 可复现性检查');
console.log(`  第 1 次: ${a.sha.slice(0, 16)}…  ${a.bytes} 字节`);
console.log(`  第 2 次: ${b.sha.slice(0, 16)}…  ${b.bytes} 字节`);
console.log(same ? '  ✔ 字节一致' : '  ✘ 不一致——存在未固定的随机源（时间戳/随机 id/遍历顺序）');

if (!same && a.bytes !== b.bytes) {
  console.log('  提示：字节数不同，通常是 updateTime 未被 WISH_FIXED_TIME 固定；');
  console.log('        若字节数相同但 hash 不同，检查 Map/Set 遍历顺序或 Date.now() 的直接使用。');
}

process.exit(same ? 0 : 1);
