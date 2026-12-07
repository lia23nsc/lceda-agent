/**
 * 统一验证入口：把「能不能证明它对」变成一条命令。
 *
 * 设计原则（见 docs/07-交付形态与验证体系.md）：
 *   · 阳性测试证明"能过"，阴性测试证明"检查器不是摆设" —— 后者更重要；
 *   · 未实现的层明确标 SKIP，绝不假装通过；
 *   · 可复现性单独作为一道闸，因为它是其他一切的地基。
 *
 * 用法：
 *   node scripts/verify-all.ts
 *   node scripts/verify-all.ts --json
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateSourceFile } from '../src/lib/eprj3/validate.ts';

const ROOT = resolve(import.meta.dirname, '..');
const POSITIVE = resolve(ROOT, 'projects/demo-minimal/out/demo.eprj3');
const ADV_DIR = resolve(ROOT, 'tests/fixtures/adversarial');
const JSON_OUT = process.argv.includes('--json');

type Result = {
  layer: string;
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
};

const results: Result[] = [];

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// 1. 阳性：正常产物必须过
// ---------------------------------------------------------------------------
function checkPositive(): void {
  if (!existsSync(POSITIVE)) {
    results.push({ layer: 'schema', name: '正例产物', status: 'skip', detail: '未找到 demo.eprj3，先跑 npm run m0' });
    return;
  }
  const r = validateSourceFile(POSITIVE);
  const clean = r.ok && r.summary.warning === 0;
  results.push({
    layer: 'schema',
    name: '正例产物通过',
    status: clean ? 'pass' : 'fail',
    detail: `ok=${r.ok} error=${r.summary.error} warning=${r.summary.warning}`,
  });
}

// ---------------------------------------------------------------------------
// 2. 阴性：对抗样本必须命中期望的 code
// ---------------------------------------------------------------------------
type Case = { file: string; expectedCode: string; layer: string; desc: string };

function checkAdversarial(): void {
  const manifestPath = resolve(ADV_DIR, 'manifest.json');
  if (!existsSync(manifestPath)) {
    results.push({ layer: 'schema', name: '对抗样本', status: 'skip', detail: '未找到 manifest.json' });
    return;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { cases: Case[] };

  for (const c of manifest.cases) {
    const file = resolve(ADV_DIR, c.file);
    if (!existsSync(file)) {
      results.push({ layer: c.layer, name: c.desc, status: 'fail', detail: `样本文件缺失：${c.file}` });
      continue;
    }
    const r = validateSourceFile(file);
    const hit = r.diagnostics.some((d) => d.code === c.expectedCode);
    results.push({
      layer: c.layer,
      name: c.desc,
      status: hit ? 'pass' : 'fail',
      detail: hit ? `命中 ${c.expectedCode}` : `未命中 ${c.expectedCode}（实得：${r.diagnostics.map((d) => d.code).join(',') || '无诊断'}）`,
    });
  }
}

// ---------------------------------------------------------------------------
// 3. 可复现：同 seed 两次生成字节一致
// ---------------------------------------------------------------------------
function checkReproducible(): void {
  try {
    const gen = () =>
      execFileSync(process.execPath, [resolve(ROOT, 'scripts/m0-minimal.ts'), '--quiet'], {
        cwd: ROOT,
        env: { ...process.env, WISH_FIXED_TIME: '1700000000000' },
        stdio: 'pipe',
      }).toString();
    gen();
    const a = sha256(readFileSync(POSITIVE));
    gen();
    const b = sha256(readFileSync(POSITIVE));
    results.push({
      layer: 'repro',
      name: '同 seed 字节一致',
      status: a === b ? 'pass' : 'fail',
      detail: a === b ? a.slice(0, 16) + '…' : `${a.slice(0, 8)}… ≠ ${b.slice(0, 8)}…`,
    });
  } catch (err) {
    results.push({ layer: 'repro', name: '同 seed 字节一致', status: 'fail', detail: (err as Error).message });
  }
}

// ---------------------------------------------------------------------------
// 4. 未实现的层：明确 SKIP，不假装通过
// ---------------------------------------------------------------------------
function declareUnimplemented(): void {
  const pending: Array<[string, string]> = [
    ['erc', 'L1 电气：未驱动输入/输出对撞/电源短路/单端网络'],
    ['sch', 'L2 原理图：导线交叉/属性重叠/网表一致'],
    ['pcb', 'L3 布局布线：约束达标/布通率/DRC'],
    ['fab', 'L4 制造：四件套/第三方查看器'],
    ['metrics', 'L5 指标：模型复算与容差判定'],
  ];
  for (const [layer, detail] of pending) {
    results.push({ layer, name: detail, status: 'skip', detail: '检查器未实现' });
  }
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------
checkPositive();
checkAdversarial();
checkReproducible();
declareUnimplemented();

const pass = results.filter((r) => r.status === 'pass').length;
const fail = results.filter((r) => r.status === 'fail').length;
const skip = results.filter((r) => r.status === 'skip').length;

if (JSON_OUT) {
  console.log(JSON.stringify({ summary: { pass, fail, skip }, results }, null, 2));
} else {
  let lastLayer = '';
  for (const r of results) {
    if (r.layer !== lastLayer) {
      console.log(`\n▶ ${r.layer}`);
      lastLayer = r.layer;
    }
    const icon = r.status === 'pass' ? '✔' : r.status === 'fail' ? '✘' : '·';
    console.log(`  ${icon} ${r.name}  ${r.detail ? `— ${r.detail}` : ''}`);
  }
  console.log(`\n汇总: ${pass} 通过 / ${fail} 失败 / ${skip} 未实现`);
  if (fail === 0 && skip > 0) {
    console.log('注意：SKIP 的层表示"尚未证明"，不等于"通过"。');
  }
}

process.exit(fail === 0 ? 0 : 1);
