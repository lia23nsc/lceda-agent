/**
 * 官方格式校验器的封装。
 *
 * 用的是 official vendor 里的零依赖整文件校验器 `validate-source.js`：
 *   node vendor/easyeda-format-skill-main/validate-source.js <file> --json
 * 它检查：记录流合法性 / 文档头 / 必填字段 / 跨原子引用 / 成组约束 / 几何合法性。
 * 它【不】检查：电气正确性、间距、可制造性 —— 那些是 kernel/checker 里自研的闸。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type Severity = 'error' | 'warning' | 'info';

/** 统一诊断结构：所有检查器（含官方校验器与自研 ERC/DRC/DFM）都返回这个形状 */
export type Diagnostic = {
  code: string;
  severity: Severity;
  message: string;
  /** 规则来源：official=官方校验器，其余为自研规则 id */
  ruleId: string;
  loc?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  fixHint?: string;
};

export type OfficialReport = {
  ok: boolean;
  summary: { error: number; warning: number; info: number; byCode: Record<string, number> };
  docs: Array<{ index: number; docType?: string; uuid?: string; records: number; atoms: number; deleted: boolean }>;
  diagnostics: Diagnostic[];
  raw: unknown;
};

const DEFAULT_VENDOR = resolve(import.meta.dirname, '../../../vendor/easyeda-format-skill-main');

export function validatorPath(vendorDir = DEFAULT_VENDOR): string {
  return join(vendorDir, 'validate-source.js');
}

function requireValidator(vendorDir: string): string {
  const p = validatorPath(vendorDir);
  if (!existsSync(p)) {
    throw new Error(
      `找不到官方校验器：${p}\n` +
        `请先下载 easyeda-format-skill 到 vendor/：\n` +
        `  curl --ssl-no-revoke -sSL -o vendor/efs.zip https://codeload.github.com/easyeda/easyeda-format-skill/zip/refs/heads/main\n` +
        `  然后用 python/unzip 解压到 vendor/easyeda-format-skill-main/`,
    );
  }
  return p;
}

type RawProblem = {
  severity?: Severity;
  code?: string;
  message?: string;
  hint?: string;
  field?: string;
  expected?: string;
  value?: unknown;
  docIndex?: number;
  docType?: string;
  docUuid?: string;
  type?: string;
  id?: string;
  fileLine?: number;
  recordIndex?: number;
};

function toDiagnostic(p: RawProblem): Diagnostic {
  const loc: Record<string, unknown> = {};
  if (p.docIndex !== undefined) loc.docIndex = p.docIndex;
  if (p.docType !== undefined) loc.docType = p.docType;
  if (p.type !== undefined) loc.type = p.type;
  if (p.id !== undefined) loc.id = p.id;
  if (p.fileLine !== undefined) loc.fileLine = p.fileLine;
  if (p.field !== undefined) loc.field = p.field;

  const evidence: Record<string, unknown> = {};
  if (p.value !== undefined) evidence.actual = p.value;
  if (p.expected !== undefined) evidence.expected = p.expected;

  return {
    code: p.code ?? 'UNKNOWN',
    severity: p.severity ?? 'error',
    ruleId: 'official/validate-source',
    message: p.message ?? '',
    ...(Object.keys(loc).length ? { loc } : {}),
    ...(Object.keys(evidence).length ? { evidence } : {}),
    ...(p.hint ? { fixHint: p.hint } : {}),
  };
}

/** 校验一段 eprj3 文本（写入临时文件后调用官方校验器） */
export function validateSourceText(text: string, vendorDir = DEFAULT_VENDOR): OfficialReport {
  const dir = mkdtempSync(join(tmpdir(), 'eprj3-'));
  const file = join(dir, 'compile.eprj3');
  writeFileSync(file, text, 'utf-8');
  return validateSourceFile(file, vendorDir);
}

/** 校验一个 eprj3 文件 */
export function validateSourceFile(file: string, vendorDir = DEFAULT_VENDOR): OfficialReport {
  const validator = requireValidator(vendorDir);
  let stdout: string;
  try {
    stdout = execFileSync(process.execPath, [validator, file, '--json'], {
      encoding: 'utf-8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    // 校验器在 ok:false 时仍可能以 0 退出；非 0 说明是运行错误
    const e = err as { stdout?: string; stderr?: string; status?: number };
    if (e.stdout && e.stdout.trim().startsWith('{')) {
      stdout = e.stdout;
    } else {
      throw new Error(`官方校验器执行失败(status=${e.status}): ${e.stderr ?? String(err)}`);
    }
  }

  const raw = JSON.parse(stdout) as {
    ok: boolean;
    summary: { error: number; warning: number; info: number; byCode: Record<string, number> };
    docs: OfficialReport['docs'];
    problems: RawProblem[];
  };

  return {
    ok: raw.ok,
    summary: raw.summary,
    docs: raw.docs ?? [],
    diagnostics: (raw.problems ?? []).map(toDiagnostic),
    raw,
  };
}

/** 把诊断渲染成人能读的文本（CLI 用） */
export function formatDiagnostics(diags: Diagnostic[]): string {
  if (diags.length === 0) return '没有发现问题。';
  const icon: Record<Severity, string> = { error: '✗', warning: '!', info: 'i' };
  const lines: string[] = [];
  for (const d of diags) {
    const where = d.loc
      ? Object.entries(d.loc)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(' ')
      : '';
    lines.push(`${icon[d.severity]} [${d.code}] ${where}`);
    lines.push(`   ${d.message}`);
    if (d.fixHint) lines.push(`   建议: ${d.fixHint}`);
  }
  return lines.join('\n');
}
