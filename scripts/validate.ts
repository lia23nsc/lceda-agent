/**
 * 校验 CLI：对任意 eprj3 文件跑官方校验器，并按 CI 语义返回退出码。
 *
 * 用法：
 *   node scripts/validate.ts <file...>
 *   node scripts/validate.ts projects/*\/out/*.eprj3
 *
 * 退出码：0 = 全部 ok；1 = 存在 error；2 = 参数或运行错误
 */

import { resolve } from 'node:path';
import { formatDiagnostics, validateSourceFile } from '../src/lib/eprj3/validate.ts';

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('用法: node scripts/validate.ts <file...>');
  process.exit(2);
}

let failed = 0;
for (const arg of args) {
  const file = resolve(arg);
  try {
    const report = validateSourceFile(file);
    const mark = report.ok ? '✔' : '✘';
    console.log(
      `${mark} ${arg}  error=${report.summary.error} warning=${report.summary.warning} info=${report.summary.info}`,
    );
    if (!report.ok) {
      failed++;
      console.log(formatDiagnostics(report.diagnostics));
      const byCode = Object.entries(report.summary.byCode)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}×${v}`)
        .join(', ');
      if (byCode) console.log(`  按码统计: ${byCode}\n`);
    }
  } catch (err) {
    console.error(`✘ ${arg}  校验器执行失败: ${(err as Error).message}`);
    failed++;
  }
}

process.exit(failed > 0 ? 1 : 0);
