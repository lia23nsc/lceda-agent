import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke } from './cli.ts';

const GLOBAL_EDA_TOOLS = new Set(['eda_project', 'eda_search', 'eda_check_footprint', 'eda_find_substitute']);

async function readActiveProject(sessionId: string): Promise<string | undefined> {
  const result = await invoke<string>(sessionId, `
    const p = await eda.dmt_Project.getCurrentProjectInfo();
    return String(p?.uuid ?? p?.projectUuid ?? '');
  `, { timeoutMs: 12000 }).catch(() => null);
  return result?.ok ? result.value : undefined;
}

export async function guardEdaProject(
  name: string,
  ctx: ToolContext,
  read = readActiveProject,
): Promise<ToolResult | undefined> {
  if (!name.startsWith('eda_') || GLOBAL_EDA_TOOLS.has(name)) return;
  const state = ctx.session.state.design as { eda?: { sessionId?: string; projectId?: string } } | null;
  const target = state?.eda;
  // Let the tool report its existing no-project prerequisite.
  if (!target?.projectId || !target.sessionId) return;
  const active = await read(target.sessionId);
  if (active === target.projectId) return;
  return {
    ok: false,
    error: {
      code: 'EDA_PROJECT_MISMATCH',
      message: '无法确认当前嘉立创工程是已保存的目标，已停止执行 ' + name,
      fixHint: '切回目标工程，核对实际状态后再继续。已有工程时使用 eda_project 的复用选项。',
    },
  };
}
