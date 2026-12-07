/**
 * PCB 布线：飞线驱动 + 逐条避让。
 *
 * 演进过程（都是实测踩出来的）：
 *  1. 最初用官方 `autoRouting` —— **在缺板框时直接拒绝启动**
 *     （`自动布线作业启动失败（引擎拒绝或画布未就绪）`）
 *  2. 改成一次 invoke 内画完所有 L 形 —— 能连通，但不同网络的走线在交叉处重合，
 *     DRC 报 20 处 `TRACE_SPACING`
 *  3. 加"冲突评分择优"，仍**在单次 invoke 内**做 —— 结果更差（83→133），
 *     因为几何快照取于布线前，看不到本轮内新增的走线，评分依据过期
 *  4. **当前做法**：把循环搬到外层，每画一条就重新读一次几何，用最新状态评分。
 *     慢（每条一次往返），但评分依据是准的。
 *
 * 仍然是单层走线：交叉处只能靠"选另一条 L 方向"来缓解，无法完全消除。
 * 彻底解决需要多层 + 过孔或迷宫布线，那是另一个量级的工程。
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

type Ratline = { net: string; x1: number; y1: number; x2: number; y2: number };
type Geom = {
  pads: Array<{ net: string; layer: number; x: number; y: number; hw: number; hh: number }>;
  lines: Array<{ net: string; layer: number; x1: number; y1: number; x2: number; y2: number; width: number }>;
};

/** 线段与轴对齐矩形是否相交（Liang–Barsky 裁剪） */
function segHitsBox(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, hw: number, hh: number,
): boolean {
  const minX = cx - hw;
  const maxX = cx + hw;
  const minY = cy - hh;
  const maxY = cy + hh;
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, ax - minX) && clip(dx, maxX - ax) && clip(-dy, ay - minY) && clip(dy, maxY - ay);
}

/** 点到线段距离 */
function pointSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * vx + (py - y1) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

/** 两线段最小距离（近似：端点投影取最小） */
function segSegDist(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  );
}

/** 单段成本：穿别人焊盘 ×10；贴别人走线（<8mil）×3。同网络不计。 */
function segCost(
  ax: number, ay: number, bx: number, by: number,
  net: string, layer: number, g: Geom,
): number {
  let cost = 0;
  for (const p of g.pads) {
    if (p.layer !== layer) continue;
    if (p.net && p.net === net) continue;
    if (segHitsBox(ax, ay, bx, by, p.x, p.y, p.hw, p.hh)) cost += 10;
  }
  for (const l of g.lines) {
    if (l.layer !== layer) continue;
    if (l.net && l.net === net) continue;
    if (segSegDist(ax, ay, bx, by, l.x1, l.y1, l.x2, l.y2) < 8) cost += 3;
  }
  return cost;
}

export type RouteResult = {
  ratlinesBefore: number;
  ratlinesAfter: number;
  traces: number;
  nets: string[];
  failed: number;
  layer: number;
  widthMil: number;
  /** 每条飞线的路径选择（越靠前越说明冲突多） */
  picks: Array<{ net: string; path: 'H-then-V' | 'V-then-H' | 'straight'; cost: number }>;
  warnings: string[];
};

/**
 * 按飞线布线（逐条避让）。
 *
 * @param input.style 'L'（默认）或 'straight'
 * @param input.layer 走线层，默认 1
 * @param input.widthMil 线宽（mil），默认 10
 * @param input.maxTraces 最多处理多少条飞线，默认 60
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
    const maxTraces = input.maxTraces ?? 60;
    const sessionId = st.sessionId;

    // ---- 1) 激活 PCB、算飞线、读初始几何 ----
    const prep = await invoke<{ ok: boolean; err?: string; ratlines: Ratline[]; geom: Geom }>(sessionId, `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic) || (boards || []).find(b => b.pcb);
      if (!board) return { ok: false, err: '没有 PCB 文档', ratlines: [], geom: { pads: [], lines: [] } };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪', ratlines: [], geom: { pads: [], lines: [] } };
      try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));

      const readRats = async () => {
        const rl = await eda.pcb_Document.getRatlines().catch(() => null);
        const items = (rl && rl.items) ? rl.items : [];
        return items.map(it => ({
          net: String(it.net || ''),
          x1: Number(it.start && it.start.x), y1: Number(it.start && it.start.y),
          x2: Number(it.end && it.end.x), y2: Number(it.end && it.end.y),
        })).filter(r => isFinite(r.x1) && isFinite(r.y1) && isFinite(r.x2) && isFinite(r.y2));
      };
      const readGeom = async () => {
        const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        const lines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) || [];
        return {
          pads: pads.map(p => {
            const pd = p.pad;
            const w = Array.isArray(pd) && pd.length >= 3 ? Number(pd[1]) || 0 : 0;
            const h = Array.isArray(pd) && pd.length >= 3 ? Number(pd[2]) || 0 : 0;
            return { net: String(p.net || ''), layer: Number(p.layer || 1), x: Number(p.x), y: Number(p.y), hw: w / 2, hh: h / 2 };
          }),
          lines: lines.filter(l => Number(l.layer) !== 11).map(l => ({
            net: String(l.net || ''), layer: Number(l.layer || 1), width: Number(l.lineWidth || 0),
            x1: Number(l.startX), y1: Number(l.startY), x2: Number(l.endX), y2: Number(l.endY),
          })),
        };
      };

      return { ok: true, ratlines: await readRats(), geom: await readGeom() };
    `, { cliPath: cli, timeoutMs: 180_000 });

    if (!prep.ok || !prep.value?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_ROUTE_FAILED',
          message: prep.value?.err ?? '准备阶段失败',
          fixHint: '确认 PCB 上已有网络与飞线（先 eda_pcb_sync）',
        },
      };
    }

    const ratlines = prep.value.ratlines.slice(0, maxTraces);
    const geom = prep.value.geom;
    if (ratlines.length === 0) {
      return {
        ok: true,
        data: {
          ratlinesBefore: 0, ratlinesAfter: 0, traces: 0, nets: [], failed: 0,
          layer, widthMil: width, picks: [],
          warnings: ['没有飞线——PCB 上可能没有待连网络，先 eda_pcb_sync 灌网络'],
        } satisfies RouteResult,
      };
    }

    // ---- 2) 逐条飞线：用**最新几何**评分选路径，画完立即更新本地几何 ----
    const picks: RouteResult['picks'] = [];
    const seenNets = new Set<string>();
    let traces = 0;
    let failed = 0;

    const drawSeg = async (net: string, x1: number, y1: number, x2: number, y2: number): Promise<boolean> => {
      if (Math.abs(x2 - x1) < 0.01 && Math.abs(y2 - y1) < 0.01) return true;
      const r = await invoke<{ ok: boolean }>(sessionId, `
        try {
          await eda.pcb_PrimitiveLine.create(${JSON.stringify(net)}, ${layer},
            ${x1}, ${y1}, ${x2}, ${y2}, ${width});
          return { ok: true };
        } catch (e) { return { ok: false }; }
      `, { cliPath: cli, timeoutMs: 60_000 });
      if (r.value?.ok) {
        // 立刻并入本地几何，让后续飞线的评分看到它
        geom.lines.push({ net, layer, width, x1, y1, x2, y2 });
        traces++;
        return true;
      }
      return false;
    };

    for (const rl of ratlines) {
      const net = rl.net;
      if (net) seenNets.add(net);

      if (style === 'straight') {
        const ok = await drawSeg(net, rl.x1, rl.y1, rl.x2, rl.y2);
        if (!ok) failed++;
        picks.push({ net, path: 'straight', cost: 0 });
        continue;
      }

      // 两条候选路径
      const costA =
        segCost(rl.x1, rl.y1, rl.x2, rl.y1, net, layer, geom) +
        segCost(rl.x2, rl.y1, rl.x2, rl.y2, net, layer, geom);
      const costB =
        segCost(rl.x1, rl.y1, rl.x1, rl.y2, net, layer, geom) +
        segCost(rl.x1, rl.y2, rl.x2, rl.y2, net, layer, geom);

      const useA = costA <= costB;
      picks.push({ net, path: useA ? 'H-then-V' : 'V-then-H', cost: useA ? costA : costB });

      const ok = useA
        ? (await drawSeg(net, rl.x1, rl.y1, rl.x2, rl.y1)) && (await drawSeg(net, rl.x2, rl.y1, rl.x2, rl.y2))
        : (await drawSeg(net, rl.x1, rl.y1, rl.x1, rl.y2)) && (await drawSeg(net, rl.x1, rl.y2, rl.x2, rl.y2));
      if (!ok) failed++;
    }

    // ---- 3) 重算飞线，验证连通性 ----
    const verify = await invoke<{ after: number }>(sessionId, `
      try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const rl = await eda.pcb_Document.getRatlines().catch(() => null);
      return { after: (rl && rl.items) ? rl.items.length : -1 };
    `, { cliPath: cli, timeoutMs: 120_000 });

    const after = verify.value?.after ?? -1;
    const warnings: string[] = [];
    if (failed > 0) warnings.push(`${failed} 条飞线画线失败`);
    if (after > 0) warnings.push(`还剩 ${after} 条飞线未连`);
    if (after === 0) warnings.push('全部飞线已连上（电气连通）');

    const highCost = picks.filter((p) => p.cost > 0).length;
    if (highCost > 0) {
      warnings.push(
        `${highCost} 条飞线在单层上无干净路径（已选冲突少的），交叉处会被 DRC 报 TRACE_SPACING。` +
          '这是单层布线的固有限制：消除需要多层+过孔或迷宫布线。定位是"先连通，再优化"。',
      );
    }

    return {
      ok: true,
      data: {
        ratlinesBefore: prep.value.ratlines.length,
        ratlinesAfter: after,
        traces,
        nets: [...seenNets],
        failed,
        layer,
        widthMil: width,
        picks,
        warnings,
      } satisfies RouteResult,
    };
  } catch (err) {
    return { ok: false, error: { code: 'PCB_ROUTE_FAILED', message: (err as Error).message } };
  }
}