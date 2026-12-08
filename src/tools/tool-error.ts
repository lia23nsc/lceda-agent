/**
 * 工具层统一的错误包装。
 *
 * **为什么需要**：几乎每个工具都是这么写的
 * ```ts
 * } catch (err) {
 *   return { ok: false, error: { code: 'EDA_PLACE_FAILED', message: (err as Error).message } };
 * }
 * ```
 * 这会把**底层真正的原因**（超时 / 找不到 CLI / 参数错）全部压平成同一个码，
 * Agent 拿到的永远只有 `EDA_PLACE_FAILED` + 一段模糊的命令文本，
 * 于是只能瞎试——实测它换料时为此绕了一大圈。
 *
 * 现在把底层码透上来：
 *   CLI_TIMEOUT   → 编辑器卡住，等一下或重新握手（重试有意义）
 *   CLI_NO_BINARY → 没装编辑器（重试没意义，直接告诉用户）
 *   CLI_BAD_OUTPUT→ CLI 输出不是 JSON（版本不匹配）
 *   其它          → 用工具自己的兜底码
 */

import { CliError } from '../lceda/cli.ts';
import type { ToolResult } from '../agent/types.ts';

/** 给一个错误补上对症的 fixHint */
function hintFor(code: string): string | undefined {
  switch (code) {
    case 'CLI_TIMEOUT':
      return (
        'CLI 已自动重试过。编辑器可能卡住或文档没就绪：' +
        '先 eda_diagnostics 看状态，或 eda_project({fresh:false}) 重新握手，再单独重试这一步'
      );
    case 'CLI_NO_BINARY':
      return '找不到嘉立创EDA CLI。确认编辑器装好并启动过，或用环境变量 LCEDA_CLI 指定路径。重试没用';
    case 'CLI_BAD_OUTPUT':
      return 'CLI 输出不是 JSON，通常是 CLI 版本和这个工具不匹配。检查 lceda-pro 版本';
    default:
      return undefined;
  }
}

/**
 * 把捕获到的异常转成 ToolResult。
 *
 * @param err        catch 到的异常
 * @param fallbackCode 底层没有具体码时用的工具级码（如 EDA_PLACE_FAILED）
 * @param extra      额外的错误字段
 */
export function toolFailure(
  err: unknown,
  fallbackCode: string,
  extra?: { fixHint?: string; details?: Record<string, unknown> },
): ToolResult {
  const e = err as { code?: string; message?: string };
  // 底层是 CliError 就透传它的码——那是 Agent 真正需要的信息
  const code = err instanceof CliError ? err.code : String(e?.code ?? fallbackCode);
  const message = String(e?.message ?? err ?? '未知错误');
  const fixHint = extra?.fixHint ?? hintFor(code);
  return {
    ok: false,
    error: {
      code,
      message,
      ...(fixHint ? { fixHint } : {}),
      ...(extra?.details ? { details: extra.details } : {}),
    },
  };
}