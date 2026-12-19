/**
 * 嘉立创EDA 专业版 CLI 适配器（官方给 AI 用的接口）。
 *
 * 官方文档：https://prodocs.lceda.cn/docs/cli-for-ai.md
 *
 * 关键事实（来自该文档）：
 *  · CLI 内置于**桌面客户端**，可执行文件是 `easyeda-pro`（国内版 `lceda-pro`）；
 *  · 浏览器/在线版**不支持** session 与 bridge 能力；
 *  · `open` 创建一个 session（一个编辑器窗口 = 一个 session），后续命令都要带 session id；
 *  · `invoke` 在该 session 里执行 JS，等于拿到整个扩展 API；
 *  · `--mcp stdio|http` 可直接把编辑器当 MCP 工具给 Agent 用；
 *  · **官方明确要求不要直接读写 `.eprj3` 文件**——编辑器与磁盘双向同步，并发写会损坏工程。
 *
 * 所以本项目的输出层应当是"调 CLI"，而不是"自己拼文件"。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function editorEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:WISH_OPENAI_KEY|DEEPSEEK_API_KEY|QWEN_TOKEN_PLAN_CN_API_KEY|OPENAI_API_KEY|DASHSCOPE_API_KEY)$/i.test(key)));
}

/** 官方 CLI 的常见安装位置（国内版在前；实测有装到非标准盘的，所以还要查进程） */
export const CANDIDATE_PATHS = [
  'C:/Program Files/lceda-pro/lceda-pro.exe',
  'C:/Program Files/easyeda-pro/easyeda-pro.exe',
  'C:/Program Files (x86)/lceda-pro/lceda-pro.exe',
  'C:/Program Files (x86)/easyeda-pro/easyeda-pro.exe',
  'E:/lcEDA/lceda-pro/lceda-pro.exe',
  'D:/lcEDA/lceda-pro/lceda-pro.exe',
];

/** 从正在运行的进程里找客户端路径（不依赖安装位置） */
export function locateCliViaProcess(): string | null {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-Process | Where-Object { $_.ProcessName -match '^(lceda|easyeda)' } | Select-Object -ExpandProperty Path -Unique",
      ],
      { encoding: 'utf-8', timeout: 20_000, windowsHide: true, env:editorEnv() },
    );
    for (const line of out.split('\n')) {
      const p = line.trim();
      if (p.toLowerCase().endsWith('.exe') && existsSync(p)) return p;
    }
    return null;
  } catch {
    return null;
  }
}

export type CliLocateResult = {
  found: boolean;
  path?: string;
  /** 从 --help 首行解析出的版本 */
  version?: string;
  /** 找到 exe 但该版本不含 CLI（例如 4.1.60 之前） */
  cliUnsupported?: boolean;
  error?: string;
};

/** 找到可用的 CLI 可执行文件 */
export function locateCli(explicitPath?: string): CliLocateResult {
  const candidates = explicitPath ? [explicitPath, ...CANDIDATE_PATHS] : CANDIDATE_PATHS;
  for (const p of candidates) {
    if (existsSync(p)) return { found: true, path: p };
  }
  const viaProc = locateCliViaProcess();
  if (viaProc) return { found: true, path: viaProc };
  // 退化到 PATH（安装器通常会加）
  return {
    found: false,
    error:
      '未找到嘉立创EDA 专业版 CLI。\n' +
      '  · 它内置于**桌面客户端**（在线版没有）；下载：https://easyeda.com/page/download\n' +
      '  · 探测过常见安装路径，也查过正在运行的进程\n' +
      '  · 可用环境变量 LCEDA_CLI 指定完整路径',
  };
}

export type CliOptions = {
  /** 可执行文件路径；不传则用 LCEDA_CLI 或自动探测 */
  cliPath?: string;
  timeoutMs?: number;
  /**
   * 瞬时故障重试次数上限（含首次），默认 2 即「失败后重试 1 次」。
   * 只对超时/被杀/管道断这类**与状态无关**的失败重试；
   * 业务错误（ok:false、参数不对）不重试——重试也不会变对。
   */
  retries?: number;
};

function resolveCli(opts: CliOptions): string {
  if (opts.cliPath) return opts.cliPath;
  const env = process.env.LCEDA_CLI;
  if (env && existsSync(env)) return env;
  const found = locateCli();
  if (!found.found || !found.path) throw new Error(found.error);
  return found.path;
}

/**
 * 判断一个失败是不是「瞬时故障」，值得重试一次。
 *
 * 实测踩过：Agent 换料时 `sch_PrimitiveComponent.create` 偶发失败，
 * 报出来的只有 `Command failed: ...`（没有真原因），
 * Agent 只能放弃换料、绕一大圈。这类失败重试一次就好了。
 *
 * 只认**明确与状态无关**的信号：超时、进程被信号杀、管道断。
 * 业务错误（ok:false、参数不对）绝不重试——重试也不会变对。
 */
export function isTransient(err: { code?: string; killed?: boolean; signal?: string; message?: string }): boolean {
  const msg = String(err.message ?? '');
  if (err.killed === true) return true; // 超时被杀
  if (err.signal) return true;
  if (err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'EPIPE') return true;
  // execFile 超时的典型措辞
  if (/timed?\s*out|timeout/i.test(msg)) return true;
  return false;
}

/** 带错误码的 CLI 失败，让上层（工具 / playbook）能按码处置 */
export class CliError extends Error {
  code: 'CLI_TIMEOUT' | 'CLI_NO_BINARY' | 'CLI_BAD_OUTPUT' | 'CLI_FAILED';
  constructor(code: CliError['code'], message: string) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

/** 把 CLI 失败整理成**能诊断**的信息：原因 + 退出码 + stderr + stdout 片段 */
export function describeFailure(err: {
  code?: string | number;
  stdout?: string;
  stderr?: string;
  message?: string;
  killed?: boolean;
  signal?: string;
}): string {
  const bits: string[] = [];
  // 先说「是什么性质的失败」——超时和业务失败的处理方式完全不同
  if (err.killed === true || /timed?\s*out|timeout/i.test(String(err.message ?? ''))) {
    bits.push('**超时**（编辑器可能卡住或文档没就绪）');
  } else if (err.signal) {
    bits.push(`被信号 ${err.signal} 终止`);
  } else if (err.code === 'ENOENT') {
    bits.push('**找不到 CLI 可执行文件**（检查 LCEDA_CLI 或安装路径）');
  } else if (err.code !== undefined && err.code !== null) {
    bits.push(`exit=${String(err.code)}`);
  }
  const stderr = String(err.stderr ?? '').trim();
  if (stderr) bits.push(`stderr=${stderr.slice(0, 300)}`);
  const stdout = String(err.stdout ?? '').trim();
  if (stdout) bits.push(`stdout=${stdout.slice(0, 300)}`);
  if (bits.length === 0) bits.push(String(err.message ?? '未知原因').slice(0, 400));
  return bits.join(' | ');
}

/** 统一执行：返回解析后的 JSON envelope */
export async function runCli<T = unknown>(
  args: string[],
  opts: CliOptions = {},
): Promise<CliEnvelope<T>> {
  const cli = resolveCli(opts);
  const attempts = Math.max(1, Math.min(3, opts.retries ?? 2));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const { stdout } = await execFileAsync(cli, args, {
        env:editorEnv(),
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      });
      try {
        return JSON.parse(stdout) as CliEnvelope<T>;
      } catch {
        throw new CliError('CLI_BAD_OUTPUT', `CLI 输出不是 JSON：${stdout.slice(0, 300)}`);
      }
    } catch (err) {
      const e = err as {
        code?: string | number;
        stdout?: string;
        stderr?: string;
        message?: string;
        killed?: boolean;
        signal?: string;
      };
      // CLI 在业务失败时可能仍以 0 退出但 ok:false；非 0 则把 stdout 里的 envelope 也解出来
      if (e.stdout && e.stdout.trim().startsWith('{')) {
        try {
          return JSON.parse(e.stdout) as CliEnvelope<T>;
        } catch {
          /* 落到下面 */
        }
      }
      // 瞬时故障重试一次（间隔 600ms，给编辑器一点时间）
      if (attempt < attempts && isTransient(e)) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      const retried = attempt > 1 ? `（已重试 ${attempt - 1} 次仍失败）` : '';
      // 带上错误码，让工具层和 error-playbook 能按码给出对症修法
      const kind: CliError['code'] =
        e.killed === true || /timed?\s*out|timeout/i.test(String(e.message ?? ''))
          ? 'CLI_TIMEOUT'
          : e.code === 'ENOENT'
            ? 'CLI_NO_BINARY'
            : 'CLI_FAILED';
      throw new CliError(kind, `CLI 执行失败${retried}：${describeFailure(e)}`);
    }
  }
  // 理论到不了这里
  throw new Error('CLI 执行失败：未知');
}

/** 探测环境（--help / doctor） */
export async function doctor(
  opts: CliOptions = {},
): Promise<{ ok: boolean; version?: string; detail: string; cliUnsupported?: boolean }> {
  const found = locateCli(opts.cliPath);
  if (!found.found) return { ok: false, detail: found.error ?? '未找到 CLI' };
  try {
    const { stdout } = await execFileAsync(found.path!, ['--help'], { timeout: 20_000, windowsHide: true, env:editorEnv() });
    const firstLine = stdout.split('\n')[0]?.trim() ?? '';
    // 老版本（如 4.1.60）没有内置 CLI：--help 会落到内嵌 node，输出 "Usage: node [options] ..."
    if (/^Usage:\s*node\b/i.test(firstLine)) {
      return {
        ok: false,
        cliUnsupported: true,
        detail:
          '该客户端版本不含内置 CLI（--help 落到了内嵌 node v…）。\n' +
          '  官方 cli-for-ai 文档对应较新版本；请在客户端里「检查更新」升级后重启，再跑一次 doctor。',
      };
    }
    return { ok: true, ...(firstLine ? { version: firstLine } : {}), detail: firstLine };
  } catch (err) {
    return { ok: false, detail: `--help 执行失败：${(err as Error).message.slice(0, 200)}` };
  }
}

/** 打开工程，返回 session id；path 为空则开一个空白编辑器 */
export async function openProject(
  projectPath: string,
  opts: CliOptions & { headless?: boolean } = {},
): Promise<{ ok: boolean; sessionId?: string; raw: CliEnvelope }> {
  const args = ['open'];
  if (projectPath.trim()) args.push('--path', projectPath);
  if (opts.headless) args.push('--headless');
  const env = await runCli<{ sessionId?: string; id?: string }>(args, opts);
  const sessionId = env.ok ? (env.value?.sessionId ?? env.value?.id) : undefined;
  return { ok: env.ok && !!sessionId, ...(sessionId ? { sessionId } : {}), raw: env };
}

/** invoke 走 --code 的长度阈值：超过则自动切 --code-file（Windows 命令行 ~32KB 限制，
 *  官方 CLI 文档明确：超长 --code 会在 spawn 时 ENAMETOOLONG 且无 JSON envelope） */
const CODE_INLINE_LIMIT = 24_000;

/** 在 session 里执行 JS（等于拿到整个扩展 API）。
 *
 * 官方公告（2026-12，Apache-2.0 仓库 easyeda/easyeda-client-cli）带来的两个升级：
 *  · `--code-file`：大段源码走文件，绕开 Windows 命令行长度限制；
 *  · `--timeout`：调用预算可调（默认 60s），与外层进程超时对齐，避免内层先到。
 */
export async function invoke<T = unknown>(
  sessionId: string,
  code: string,
  opts: CliOptions & { file?: string; timeoutMs?: number; cliArgs?: Record<string, unknown> } = {},
): Promise<CliEnvelope<T>> {
  const args = ['invoke', '--session', sessionId];

  // 超时透传：内层 invoke 预算与外层执行超时对齐（内层默认 60s，外层 120s，
  // 不对齐时会出现「外层还在等、内层已放弃」的错位）
  const budget = Math.min(opts.timeoutMs ?? 120_000, 600_000);
  args.push('--timeout', String(budget));

  // **参数走官方的 --args，不要拼进脚本。**
  //
  // 以前参数是用模板字符串插值塞进脚本的（const nets = ${JSON.stringify(nets)}），
  // 脚本因此只能写在模板字符串里，反引号和反斜杠都会被转义破坏。
  // 官方 CLI 提供了 --args：脚本里通过 __CLI__.args 读取，
  // 这样编辑器端脚本可以放在独立的 .ts 常量或 .js 文件里，不再依赖插值。
  // 官方要求 args 必须是 JSON 对象（数组会被拒绝）。
  if (opts.cliArgs !== undefined) {
    if (opts.cliArgs === null || typeof opts.cliArgs !== 'object' || Array.isArray(opts.cliArgs)) {
      throw new Error('cliArgs 必须是对象（官方 --args 只接受 JSON 对象）');
    }
    args.push('--args', JSON.stringify(opts.cliArgs));
  }

  if (opts.file) {
    // 显式指定文件
    args.push('--code-file', opts.file);
  } else if (code.length > CODE_INLINE_LIMIT) {
    // 大代码自动落临时文件（OS 限制会在 spawn 前拒绝，连 JSON envelope 都没有）
    const { writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tmp = join(tmpdir(), `wish-invoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.js`);
    writeFileSync(tmp, code, 'utf-8');
    try {
      args.push('--code-file', tmp);
      return await runCli<T>(args, opts);
    } finally {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 清理失败不影响结果 */
      }
    }
  } else {
    args.push('--code', code);
  }
  return runCli<T>(args, opts);
}

/** 列 session */
export async function listSessions(opts: CliOptions = {}): Promise<CliEnvelope> {
  return runCli(['session', 'list'], opts);
}

/** 查 API（不要凭记忆猜签名） */
export async function queryApi(keyword: string, opts: CliOptions = {}): Promise<CliEnvelope> {
  return runCli(['doc', 'api', '--search', keyword], opts);
}

/** 用官方校验器校验一份 eprj3 源文件 */
export async function validateFormat(file: string, opts: CliOptions = {}): Promise<CliEnvelope> {
  return runCli(['format', 'validate', file], opts);
}

/** 运行模式的切换参数（offline / half_offline） */
export type RunMode = 'offline' | 'half_offline' | 'online';

export async function queryMode(opts: CliOptions = {}): Promise<CliEnvelope<{ mode?: RunMode }>> {
  return runCli<{ mode?: RunMode }>(['mode', 'query'], opts);
}

export async function switchMode(mode: RunMode, opts: CliOptions = {}): Promise<CliEnvelope> {
  return runCli(['mode', 'switch', '--mode', mode], opts);
}

/** 本机是否具备 CLII 能力 */
export function cliAvailable(opts: CliOptions = {}): boolean {
  try {
    resolveCli(opts);
    return true;
  } catch {
    return false;
  }
}
