/**
 * PCB 布线：自己按飞线（ratline）画走线，**不依赖官方 autoRouting**。
 *
 * 为什么不用 autoRouting：实测在缺板框时它直接拒绝启动
 * （`自动布线作业启动失败（引擎拒绝或画布未就绪）`），而板框在当前模式下无法用 API 创建。
 * 所以走飞线驱动的最小布线：读 ratlines → 按每条飞线画 L 形折线。
 *
 * 实测要点：
 *  · `pcb_Document.getRatlines()` 返回 `{ items: [...] }`，每项有 `net` / `start` / `end`
 *  · `pcb_PrimitiveLine.create(net, layer, x1, y1, x2, y2, width)` 可用（layer 1 = 顶层）
 *  · **有飞线时才能画线**：PCB 上没有网络关系时这个 API 会抛内部错误
 *    （`Cannot read properties of undefined (reading 'primitiveId')`）
 *  · 布线后飞线数量应减少；剩 0 表示全部连通
 */

import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';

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

export type RouteResult = {
  /** 布线前 / 后的飞线数 */
  ratlinesBefore: number;
  ratlinesAfter: number;
  /** 画出的走线段数 */
  traces: number;
  /** 涉及的网络 */
  nets: string[];
  /** 画失败的飞线条数 */
  failed: number;
  /** 走线层 */
  layer: number;
  widthMil: number;
  warnings: string[];
};

/**
 * 按飞线布线。
 *
 * @param input.style 'L'（默认，先水平再垂直）或 'straight'（直线，可能压焊盘）
 * @param input.layer 走线层，默认 1（顶层）
 * @param input.widthMil 线宽（mil），默认 10
 * @param input.maxTraces 最多画多少段（防跑飞），默认 200
 */
export async function edaPcbRoute(
  input: { style?: 'L' | 'straight'; layer?: number; widthMil?: number; maxTraces?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const cli = cliPath();
    const style = input.style ?? 'L';
    const layer = input.layer ?? 1;
    const width = input.widthMil ?? 10;
    const maxTraces = input.maxTraces ?? 200;

    const r = await invoke<{
      ok: boolean;
      err?: string;
      before: number;
      after: number;
      traces: number;
      failed: number;
      nets: string[];
    }>(st.sessionId, `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic) || (boards || []).find(b => b.pcb);
      if (!board) return { ok: false, err: '没有 PCB 文档', before: 0, after: 0, traces: 0, failed: 0, nets: [] };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪', before: 0, after: 0, traces: 0, failed: 0, nets: [] };

      // 先让引擎算出飞线（不调用的话 getRatlines 可能拿到空/旧数据）
      try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));

      const readRat = async () => {
        const rl = await eda.pcb_Document.getRatlines().catch(() => null);
        return (rl && rl.items) ? rl.items : [];
      };

      const before = await readRat();
      if (before.length === 0) {
        return { ok: true, before: 0, after: 0, traces: 0, failed: 0, nets: [],
                 err: '没有飞线（PCB 上可能已经没有待连的网络，或还没同步网络）' };
      }

      const seenNets = {};
      let traces = 0;
      let failed = 0;
      const limit = Math.min(before.length, ${maxTraces});

      for (let i = 0; i < limit; i++) {
        const it = before[i];
        const net = String(it.net || '');
        const x1 = Number(it.start && it.start.x);
        const y1 = Number(it.start && it.start.y);
        const x2 = Number(it.end && it.end.x);
        const y2 = Number(it.end && it.end.y);
        if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2)) { failed++; continue; }
        if (net) seenNets[net] = true;

        try {
          if (${JSON.stringify(style)} === 'straight') {
            await eda.pcb_PrimitiveLine.create(net, ${layer}, x1, y1, x2, y2, ${width});
            traces++;
          } else {
            // L 形：先水平到 (x2, y1)，再垂直到 (x2, y2)，两段同网络保证连通。
            //
            // 试过"按冲突评分在两条 L 路径间择优"，但**结果更差**
            // （DRC 违规 83 → 133）：几何快照是布线前取的，看不到本轮回话内新增的走线，
            // 评分依据本身是过期的。要做对必须每画一段就重建几何索引并做真正的迷宫布线，
            // 那是另一个量级的工程。这里保留最简单的实现，并如实报告交叉问题。
            if (Math.abs(x2 - x1) > 0.01) {
              await eda.pcb_PrimitiveLine.create(net, ${layer}, x1, y1, x2, y1, ${width});
              traces++;
            }
            if (Math.abs(y2 - y1) > 0.01) {
              await eda.pcb_PrimitiveLine.create(net, ${layer}, x2, y1, x2, y2, ${width});
              traces++;
            }
          }
        } catch (e) {
          failed++;
        }
      }

      await new Promise(r => setTimeout(r, 1200));
      try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const after = await readRat();

      return {
        ok: true,
        before: before.length,
        after: after.length,
        traces, failed,
        nets: Object.keys(seenNets),
      };
    `, { cliPath: cli, timeoutMs: 540_000 });

    const v = r.value;
    if (!r.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_ROUTE_FAILED',
          message: v?.err ?? JSON.stringify(r.error).slice(0, 250),
          fixHint: '确认 PCB 上已有网络与飞线（先 eda_pcb_sync），再重试',
        },
      };
    }

    const warnings: string[] = [];
    if (v.before === 0) warnings.push('没有飞线——PCB 上可能没有待连网络，先 eda_pcb_sync 灌网络');
    if (v.failed > 0) warnings.push(`${v.failed} 条飞线画线失败`);
    if (v.after > 0 && v.before > 0) {
      warnings.push(`还剩 ${v.after} 条飞线未连（可能被 maxTraces 截断）`);
    }
    if (v.after === 0 && v.before > 0) {
      warnings.push('全部飞线已连上（**电气连通**）');
      // 诚实定位：单层 L 形布线必然存在跨网络交叉，这不是"能下单的布线"
      warnings.push(
        '注意：这是单层 L 形基础布线，不同网络的走线会在交叉处贴在一起（DRC 会报 TRACE_SPACING）。' +
          '消除交叉需要多层布线 + 过孔，或人工整理。定位是"先连通，再优化"，不要当成可制造的成品布线。',
      );
    }

    return {
      ok: true,
      data: {
        ratlinesBefore: v.before,
        ratlinesAfter: v.after,
        traces: v.traces,
        nets: v.nets,
        failed: v.failed,
        layer,
        widthMil: width,
        warnings,
        hint: v.after === 0 ? '布线完成，建议 eda_review({scope:"pcb"}) 复核间距' : '还有飞线未连，可再跑一次或调整 style',
      } satisfies RouteResult & { hint: string },
    };
  } catch (err) {
    return { ok: false, error: { code: 'PCB_ROUTE_FAILED', message: (err as Error).message } };
  }
}