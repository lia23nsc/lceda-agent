/**
 * PCB 铺铜（copper pour）。
 *
 * 为什么需要：GND 用**铺铜**连接是行业标准做法，比拉一堆 GND 走线更好——
 * 阻抗低、散热好、少占走线通道。那套 EasyEDA-MCP 的工作流也是这么排的：
 * 「手工布电源 → GND 扇出 → 自动布小信号 → 顶层/底层铺 GND」。
 *
 * 关键点（都是踩过的）：
 *  · `pcb_PrimitivePour.create(net, layer, complexPolygon, ...)` 要 `IPCB_Polygon` 对象，
 *    而 `createPolygon` 的**坐标格式必须是** `[x0, y0, 'L', x1, y1, ...]`
 *    （起点 + 单个 'L' + 坐标对 + 闭合）。格式错就返回 undefined 且不报错。
 *  · 铺铜区域要比板框**内缩**，否则铜皮压到板边，DRC 会报间距违规。
 *  · 铺完要 `rebuildAllCopperRegions()` 才真正算出填充几何。
 */

import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import { POUR_JS } from '../lceda/scripts/pour.ts';
import { toolFailure } from './tool-error.ts';

type EdaState = { sessionId?: string };

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

export type PourResult = {
  /** 实际铺出来的铺铜数量（回读确认） */
  pourCount: number;
  /** 每个铺铜的 { net, layer } */
  pours: Array<{ net: string; layer: number }>;
  /** 铺铜区域（内缩后的板框 bbox） */
  region: { minX: number; minY: number; maxX: number; maxY: number } | null;
  /** 跳过的层/网络及原因 */
  skipped: string[];
  /** 被替换掉的旧铺铜数量 */
  removed?: number;
  warnings: string[];
};

/**
 * 在板框范围内铺铜。
 *
 * @param input.nets   要铺的网络，默认 `['GND']`
 * @param input.layers 要铺的层，默认 `[1]`（顶层；传 [1,2] 就双面铺）
 * @param input.inset  相对板框的内缩量（mil），默认 20
 * @param input.rebuild 铺完是否重建填充几何，默认 true
 */
export async function edaPcbPour(
  input: { nets?: string[]; layers?: number[]; inset?: number; rebuild?: boolean; replace?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const nets = (input.nets?.length ? input.nets : ['GND']).map((n) => n.trim()).filter(Boolean);
    const layers = input.layers?.length ? input.layers : [1];
    if (layers.some(id => id !== 1 && id !== 2)) {
      return { ok:false, error:{code:'INVALID_INPUT',message:'当前铺铜仅支持双铜层板的顶层、底层'} };
    }
    const inset = Math.max(0, Number(input.inset ?? 20));
    const rebuild = input.rebuild !== false;
    // 默认替换同网络同层的旧铺铜：不替换的话每调用一次就多一层铺铜，
    // 实测跑两遍 e2e 会得到「GND@层1, GND@层1」两个重叠铺铜，DRC 和填充几何都会乱。
    const replace = input.replace !== false;
    const cli = cliPath();

    if (nets.length === 0 || layers.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'nets / layers 不能为空' } };
    }

    const r = await invoke<{
      ok: boolean;
      err?: string;
      region?: { minX: number; minY: number; maxX: number; maxY: number } | null;
      pours?: Array<{ net: string; layer: number }>;
      skipped?: string[];
      created?: number;
      removed?: number;
    }>(st.sessionId, POUR_JS, {
      cliPath: cli,
      timeoutMs: 120_000,
      // 参数走官方 --args，脚本里用 __CLI__.args 读。
      cliArgs: { nets, layers, inset, replace, rebuild },
    });

    const v = r.value;
    if (!r.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_POUR_FAILED',
          message: v?.err ?? JSON.stringify(r.error).slice(0, 250),
          fixHint: '先确认 PCB 上有板框（eda_pcb_outline），铺铜区域靠它内缩得出',
        },
      };
    }

    const pours = v.pours ?? [];
    const warnings: string[] = [];
    if (pours.length === 0) warnings.push('回读不到任何铺铜——可能创建失败');
    for (const s of v.skipped ?? []) warnings.push(s);
    if (!v.region) warnings.push('没算出铺铜区域');

    return {
      ok: true,
      data: {
        pourCount: pours.length,
        pours,
        region: v.region ?? null,
        skipped: v.skipped ?? [],
        ...(v.removed ? { removed: v.removed } : {}),
        warnings,
      } satisfies PourResult,
    };
  } catch (err) {
    return toolFailure(err, 'PCB_POUR_FAILED');
  }
}
