/**
 * `wish report` —— 把一次实跑的结果导出成可给人看的静态审阅台。
 *
 * 做的事：采集 A 路径实跑证据（审查 / PCB / 制造文件 / 截图）→ 写 report-data.json
 *        → 调 `ui/_src/build.mjs` 内联成单文件 `report.html`。
 *
 * 为什么单独一步而不是让 agent 自己写 HTML：报告是**给人看**的，
 * 需要固定的视觉语义（mustFix 红 / blocked 灰 / skipped 显式列出）。
 * 让模型每次重写会漂移，所以模板固定，只换数据。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Session } from '../agent/session.ts';
import { collectReportData } from '../report/collect.ts';
import type { WishReportV2 } from '../report/collect.ts';

export type ReportOptions = {
  /** 工程目录 */
  dir: string;
  /** 报告数据输出路径（默认 <dir>/build/report-data.json） */
  dataOut?: string;
  /** 生成的 HTML 路径（默认 ui/report.html） */
  htmlOut?: string;
  /** 制造文件目录（相对工程目录，默认 build/fab） */
  fabDir?: string;
  /** 原理图截图（相对工程目录，默认 build/schematic.png） */
  snapshotPath?: string;
  /** 只采数据不构建 HTML */
  dataOnly?: boolean;
};

export type ReportResult = {
  dataPath: string;
  htmlPath: string | null;
  built: boolean;
  summary: {
    verdict: string;
    mustFix: number;
    blocked: number;
    artifacts: number;
    shots: number;
    pcbComponents: number | null;
  };
  warnings: string[];
};

/** 构建 HTML（复用 ui/_src/build.mjs，不重复实现内联逻辑） */
function buildHtml(repoRoot: string, dataPath: string, outPath: string): { ok: boolean; error?: string } {
  const buildScript = resolve(repoRoot, 'ui/_src/build.mjs');
  if (!existsSync(buildScript)) return { ok: false, error: `找不到 ${buildScript}` };
  try {
    execFileSync(process.execPath, [buildScript], {
      cwd: repoRoot,
      // WISH_REPORT_DATA 指定数据源；WISH_REPORT_OUT 指定输出路径
      // （不指定输出就会覆盖仓库里的示例报告 ui/report.html）
      env: { ...process.env, WISH_REPORT_DATA: dataPath, WISH_REPORT_OUT: outPath },
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 120_000,
    });
    return { ok: true };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.stdout || e.message || '').slice(0, 400) };
  }
}

export async function runReport(opts: ReportOptions): Promise<ReportResult> {
  const session = Session.open(opts.dir);
  const ctx = session.context();
  const warnings: string[] = [];

  const data = await collectReportData(
    {
      ...(opts.fabDir ? { fabDir: opts.fabDir } : {}),
      ...(opts.snapshotPath ? { snapshotPath: opts.snapshotPath } : {}),
    },
    ctx,
  );

  const dataPath = resolve(opts.dir, opts.dataOut ?? 'build/report-data.json');
  mkdirSync(dirname(dataPath), { recursive: true });
  writeFileSync(dataPath, JSON.stringify(data, null, 2), 'utf-8');

  const review = (data.review ?? {}) as Record<string, unknown>;
  const mustFix = Array.isArray(review.mustFix) ? review.mustFix.length : 0;
  const blocked = Array.isArray(review.blocked) ? review.blocked.length : 0;

  let htmlPath: string | null = null;
  let built = false;
  if (!opts.dataOnly) {
    // 构建脚本读 examples/report-data/demo.json；这里通过环境变量指向真实数据
    // 注意：必须用 fileURLToPath，new URL().pathname 会把空格编码成 %20，
    // 导致 "找不到 .../DeepSeek%20Harness/..." 这种假路径错误。
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    // 默认输出到工程目录，**不覆盖**仓库里的示例报告 ui/report.html
    const outAbs = resolve(opts.dir, opts.htmlOut ?? 'build/report.html');
    const res = buildHtml(repoRoot, dataPath, outAbs);
    if (res.ok) {
      htmlPath = outAbs;
      built = true;
    } else {
      warnings.push(`HTML 构建失败：${res.error ?? '未知原因'}`);
    }
  }

  const metaWarn = (data.meta as { warnings?: string[] }).warnings ?? [];
  warnings.push(...metaWarn);

  return {
    dataPath,
    htmlPath,
    built,
    summary: {
      verdict: String(review.verdict ?? 'unknown'),
      mustFix,
      blocked,
      artifacts: data.artifacts.length,
      shots: data.shots?.length ?? 0,
      pcbComponents:
        data.pcb && typeof (data.pcb as { components?: number }).components === 'number'
          ? (data.pcb as { components: number }).components
          : null,
    },
    warnings,
  };
}

/** 给 CLI 用的纯文本摘要 */
export function formatReportSummary(r: ReportResult): string {
  const lines: string[] = [];
  lines.push(`数据: ${r.dataPath}`);
  if (r.built && r.htmlPath) lines.push(`报告: ${r.htmlPath}（双击打开）`);
  else lines.push('报告: 未构建 HTML（只产出数据）');
  lines.push('');
  lines.push(`审查结论: ${r.summary.verdict}`);
  lines.push(`  必须修: ${r.summary.mustFix} 项`);
  lines.push(`  环境限制: ${r.summary.blocked} 项`);
  lines.push(`  制造文件: ${r.summary.artifacts} 个`);
  lines.push(`  截图: ${r.summary.shots} 张`);
  if (r.summary.pcbComponents !== null) lines.push(`  PCB 元件: ${r.summary.pcbComponents} 个`);
  if (r.warnings.length > 0) {
    lines.push('');
    lines.push('注意:');
    for (const w of r.warnings) lines.push(`  · ${w}`);
  }
  return lines.join('\n');
}

export type { WishReportV2 };