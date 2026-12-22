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
import { TWO_LAYER_GUARD_JS } from '../lceda/pcb-layers.ts';
import { routeOnGrid } from '../lceda/router.ts';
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
  /** 是否全部布通（false 说明板上还有飞线，不能直接制造） */
  complete?: boolean;
  traces: number;
  nets: string[];
  failed: number;
  layer: number;
  /** 实际用到的层（双面板时是 [1,2]） */
  usedLayers?: number[];
  /** 打的过孔数 */
  vias?: number;
  widthMil: number;
  /** 每条飞线的路径选择（越靠前越说明冲突多） */
  picks: Array<{ net: string; path: 'H-then-V' | 'V-then-H' | 'straight'; cost: number }>;
  warnings: string[];
  hint?: string;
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
  input: {
    style?: 'L' | 'straight';
    layer?: number;
    widthMil?: number;
    maxTraces?: number;
    /** astar（默认，网格寻路，尽量不交叉）| lshape（旧的两条 L 形候选）| official（官方极速引擎） */
    engine?: 'astar' | 'lshape' | 'official';
    /** A* 网格步长（mil），默认 10 */
    gridStep?: number;
    /** 最小间距（mil），默认 8 */
    clearanceMil?: number;
    /** 跳过这些网络（比如 GND 交给铺铜连接），默认 [] */
    skipNets?: string[];
    /**
     * 要布哪几层，默认 `[layer]` 即只布主层。
     * 传 `[1,2]` 走**双面板**：先在顶层布，布不通的自动换到底层并打两个过孔。
     * 引脚密集（SOP/QFN）的板单层物理上布不下，必须用这个。
     */
    layers?: number[];
    /** 过孔孔径（mil），默认 12 */
    viaHoleMil?: number;
    /** 过孔外径（mil），默认 24 */
    viaDiaMil?: number;
    /**
     * 仅 engine:"official" 用：布线前先把板子设计规则切到这个工艺档位
     * （'standard' | 'fine' | 'ultrafine'）。引擎与 DRC 用同一组数值，布出来的线 DRC 才认。
     */
    straightExits?: boolean;
    rulesPreset?: 'standard' | 'fine' | 'ultrafine';
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const cli = cliPath();
    if ([input.layer ?? 1, ...(input.layers ?? [])].some(id => id !== 1 && id !== 2)) {
      return { ok:false, error:{code:'INVALID_INPUT',message:'当前布线仅支持双铜层板的顶层、底层'} };
    }

    // ======================= 官方极速引擎分支 =======================
    //
    // 嘉立创官方 CLI 文档（prodocs.easyeda.com/docs/cli-for-ai.md §8.12）明确推荐
    // `pcb_Document.startAutoRouting({ optimization: ULTRA_FAST })`。
    // 实测同一块 Type-C 板（5 器件 / 4 网络）：
    //   官方引擎：4 秒、布通 100%、零飞线
    //   手写 A*：28 秒、剩 1~3 条飞线
    //
    // 但有一个**必须配对使用**的前提：引擎按 engineConfig 布线，而 DRC 按**板子的设计规则**检查。
    // 只改布线参数不改规则 → 引擎 6mil 布通、DRC 按 10mil 报 DRC_PAD_TRACE × 10。
    // 所以这里会先读板规线宽，用它作为引擎线宽（保持两边一致）；
    // 想用细线工艺就先调 eda_pcb_rules({action:"set",preset:"fine"})。
    if (input.engine === 'official') {
      const preset = input.rulesPreset;
      let applied = '';
      if (preset) {
        const { edaPcbRules } = await import('./eda-rules.ts');
        const rr = await edaPcbRules({ action: 'set', preset }, ctx);
        if (!rr.ok) return rr;
        applied = ((rr.data as { label?: string }).label) ?? preset;
      }
      const t0 = Date.now();
      const run = await invoke<{ state: string; progress: number; error?: unknown; widthMil: number | null; nets: number; skipped: string[]; layerIssue?: string }>(
        st.sessionId,
        `${TWO_LAYER_GUARD_JS}
         const rc = await eda.pcb_Drc.getCurrentRuleConfiguration();
         const tr = rc && rc.config && rc.config.Physics && rc.config.Physics.Track && rc.config.Physics.Track.copperThickness1oz;
         const wMm = tr && tr.form && tr.form.data && tr.form.data['1'] ? tr.form.data['1'].defaultValue : null;
         // 引擎线宽 = 板规线宽（mm -> mil），保证布出来的线 DRC 认可
         const wMil = wMm === null ? 10 : wMm / 0.0254;
         const skip = ${JSON.stringify(input.skipNets ?? [])};
         const sig = layerReadback.layers.filter(l => l.type === 'SIGNAL' && l.layerStatus === 1);
         const job = await eda.pcb_Document.startAutoRouting({
           optimization: EPCB_AutoRoutingOptimization.ULTRA_FAST,
           existingPrimitiveMode: EPCB_AutoRoutingExistingPrimitiveMode.REMOVE,
           engineConfig: {
             rules: { width: wMil, clearance: wMil >= 9 ? 6 : wMil, padClearance: wMil >= 9 ? 6 : wMil },
             layers: sig.map(l => ({ id: l.id })),
             classes: [{ name: 'ALL', nets: ['*'], width: wMil, neck: Math.max(5, wMil - 1) }],
             skipNets: skip,
           },
         });
         let st = null;
         for (;;) {
           st = await eda.pcb_Document.getAutoJobStatus(job.jobId);
           if (!st) throw new Error('auto job ' + job.jobId + ' not found');
           if (['completed','failed','canceled'].includes(st.state)) break;
           await new Promise((res, rej) => { if (!eda.sys_Timer.setTimeoutTimer('ar-' + job.jobId, 1000, res)) rej(new Error('定时器创建失败')); });
         }
         return { state: st.state, progress: st.progress, error: st.error, widthMil: wMil, nets: 0, skipped: skip };`,
        { cliPath: cli, timeoutMs: 180_000 },
      );
      const ms = ((Date.now() - t0) / 1000).toFixed(1);
      if (!run.ok) {
        return {
          ok: false,
          error: {
            code: 'OFFICIAL_ROUTE_FAILED',
            message: `官方布线引擎启动失败：${run.error?.message ?? '未知'}`,
            fixHint: '确认 PCB 文档已激活（先 eda_pcb_sync / eda_pcb_outline），官方文档注明未激活时作业会停在扇出阶段',
          },
        };
      }
      const v = run.value!;
      if (v.layerIssue) return {ok:false,error:{code:'PCB_LAYERS_BLOCKED',message:v.layerIssue}};
      // 读结果
      const cnt = await invoke<{ lines: number; vias: number; ratlines: number | null }>(
        st.sessionId,
        `const ratlines = await eda.pcb_Document.getRatlines().catch(() => null);
         return { lines: ((await eda.pcb_PrimitiveLine.getAll().catch(()=>[]))||[]).length,
                   vias: ((await eda.pcb_PrimitiveVia.getAll().catch(()=>[]))||[]).length,
                   ratlines: Array.isArray(ratlines?.items) ? ratlines.items.length : null };`,
        { cliPath: cli, timeoutMs: 60_000 },
      ).catch(() => null);
      const c = cnt?.value ?? { lines: 0, vias: 0, ratlines: null };
      if (v.state!=='completed') return {ok:false,error:{code:'PCB_ROUTE_FAILED',message:'官方引擎未完成：'+v.state}};
      const {inspectExits,straighten}=await import('../kernel/layout/pad-exits.ts');
      const copperSession=st.sessionId;
      const readCopper=async()=>invoke<import('../kernel/layout/pad-exits.ts').RouteGeometry & {remaining:number|null}>(
        copperSession,`
        const pads=await eda.pcb_PrimitivePad.getAll();
        const owners=await eda.pcb_PrimitiveComponent.getAll().catch(()=>[]);
        function pinName(p){
          const match=owners.filter(c=>c.primitiveId && String(p.primitiveId).startsWith(c.primitiveId));
          return match.length===1 && match[0].designator && p.padNumber!=null
            ? match[0].designator+'.'+p.padNumber : '';
        }
        const lines=await eda.pcb_PrimitiveLine.getAll();
        const vias=await eda.pcb_PrimitiveVia.getAll();
        const rats=await eda.pcb_Document.getRatlines();
        return {
          remaining:Array.isArray(rats?.items)?rats.items.length:null,
          pads:pads.map(p=>({pin:pinName(p),net:p.net,layer:Number(p.layer),x:Number(p.x),y:Number(p.y),
            w:Number(p.pad?.[1]),h:Number(p.pad?.[2]),angle:Number(p.rotation||0)})),
          vias:vias.map(v=>({net:v.net,x:Number(v.x),y:Number(v.y),diameter:Number(v.diameter)||30})),
          lines:lines.map(l=>({id:l.primitiveId,width:Number(l.lineWidth),net:l.net,layer:Number(l.layer),
            x1:Number(l.startX),y1:Number(l.startY),x2:Number(l.endX),y2:Number(l.endY)}))
        };`,{cliPath:cli,timeoutMs:60000}).catch(()=>null);
      let geom=input.straightExits?(await readCopper())?.value:null;
      let corrected=0;
      if(input.straightExits && !geom) throw Error('Missing copper geometry');
      if(geom && geom.remaining===0) {
        const edits=straighten(geom);
        if(edits.length){
          const appliedLines=await invoke<number>(copperSession,`
            ${TWO_LAYER_GUARD_JS}
            const edits=${JSON.stringify(edits)};
            const ids=new Set((await eda.pcb_PrimitiveLine.getAll()).map(l=>l.primitiveId));
            if(edits.some(e=>!ids.has(e.id))) throw Error('Copper changed');
            for(const edit of edits) for(const s of edit.segments) {
              const made=await eda.pcb_PrimitiveLine.create(s.net,s.layer,s.x1,s.y1,s.x2,s.y2,s.width);
              if(!made) throw Error('Copper creation failed');
            }
            await eda.pcb_PrimitiveLine.delete(edits.map(e=>e.id));
            await new Promise(r=>setTimeout(r,600));
            return edits.length;`,{cliPath:cli,timeoutMs:60000,retries:0});
          if(!appliedLines.ok || appliedLines.value!==edits.length) throw Error('Unconfirmed pad breakout edit');
          geom=(await readCopper())?.value;
          if(!geom || edits.some(e=>geom!.lines.some((l:{id:string})=>l.id===e.id))) throw Error('Unconfirmed copper readback');
          corrected=edits.length;
        }
        c.lines=geom.lines.length;
        c.ratlines=geom.remaining;
      }
      const padExits=geom?{...inspectExits(geom.pads,geom.lines),corrected}:null;
      const copper=geom?(await import('../kernel/layout/board-rules.ts')).compactCopper(geom):undefined;
      const remaining = c.ratlines === null ? '飞线数未能读取' : '剩 ' + c.ratlines + ' 条飞线';
      const data = {
          engine: 'official' as const,
          jobState: v.state,
          progress: v.progress,
          seconds: Number(ms),
          traces: c.lines,
          padExits,
          copper,
          vias: c.vias,
          ratlinesAfter: c.ratlines,
          complete: v.state === 'completed' && c.ratlines === 0,
          routeWidthMil: Number(v.widthMil.toFixed(1)),
          ...(applied ? { rulesApplied: applied } : {}),
          skipNets: v.skipped,
          hint: c.ratlines===0
            ? '官方布线及回读完成，继续检查出线与官方 DRC。'
            : remaining+'，制造前必须完成剩余连接。',
      };
      if(copper && JSON.stringify({ok:true,data}).length>3900) data.copper=undefined;
      return {ok:true,data};
    }

    const style = input.style ?? 'L';
    const layer = input.layer ?? 1;
    const width = input.widthMil ?? 10;
    const maxTraces = input.maxTraces ?? 60;
    const useAstar = (input.engine ?? 'astar') === 'astar';
    const gridStep = Math.max(4, Math.min(40, input.gridStep ?? 10));
    const clearanceMil = Math.max(4, input.clearanceMil ?? 8);
    // 过孔尺寸（mil）：常见 0.3/0.6mm ≈ 12/24mil
    const viaHole = Math.max(6, input.viaHoleMil ?? 12);
    const viaDia = Math.max(viaHole + 6, input.viaDiaMil ?? 24);
    // 要布几层：默认只布主层；传 [1,2] 就走双面板（布不通的自动换到底层 + 过孔）
    const routeLayers = [...new Set(input.layers?.length ? input.layers : [layer])];
    const dualLayer = routeLayers.length > 1;
    // 跳过的网络（典型用途：GND 不拉走线，靠铺铜连接）
    const skipSet = new Set((input.skipNets ?? []).map((n) => n.trim()).filter(Boolean));
    const sessionId = st.sessionId;

    // ---- 1) 激活 PCB、算飞线、读初始几何 ----
    const prep = await invoke<{ ok: boolean; err?: string; ratlines: Ratline[]; geom: Geom }>(sessionId, `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic) || (boards || []).find(b => b.pcb);
      if (!board) return { ok: false, err: '没有 PCB 文档', ratlines: [], geom: { pads: [], lines: [] } };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪', ratlines: [], geom: { pads: [], lines: [] } };
      ${TWO_LAYER_GUARD_JS}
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

    // ---- 布线区域：优先用板框，没有就按焊盘范围外扩 ----
    let bounds = { minX: -5000, minY: -5000, maxX: 5000, maxY: 5000 };
    const allX = geom.pads.map((p) => p.x);
    const allY = geom.pads.map((p) => p.y);
    if (allX.length > 0) {
      bounds = {
        minX: Math.min(...allX) - 300,
        maxX: Math.max(...allX) + 300,
        minY: Math.min(...allY) - 300,
        maxY: Math.max(...allY) + 300,
      };
    }
    // 有板框就以板框为准（略内缩，避免走线贴边）
    try {
      const ob = await invoke<{ box?: { minX: number; minY: number; maxX: number; maxY: number } }>(sessionId, `
        const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
        if (!pcbs || pcbs.length === 0) return {};
        await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
        await eda.dmt_EditorControl.waitForDocumentReady(pcbs[0].uuid, 20000);
        const pl = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
        const o = pl.find(x => Number(x.layer) === 11);
        if (!o) return {};
        let src = [];
        try { src = o.polygon && o.polygon.getSource ? o.polygon.getSource() : []; } catch (e) {}
        const nums = [];
        for (let i = 0; i < src.length; i++) if (typeof src[i] === 'number' && isFinite(src[i])) nums.push(src[i]);
        if (nums.length < 6) return {};
        const xs = [], ys = [];
        for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
        return { box: { minX: Math.min.apply(null, xs), maxX: Math.max.apply(null, xs), minY: Math.min.apply(null, ys), maxY: Math.max.apply(null, ys) } };
      `, { cliPath: cli, timeoutMs: 120_000 });
      const box = ob.value?.box;
      if (box && box.maxX > box.minX && box.maxY > box.minY) {
        const inset = clearanceMil + width;
        bounds = { minX: box.minX + inset, maxX: box.maxX - inset, minY: box.minY + inset, maxY: box.maxY - inset };
      }
    } catch (e) {}

    // ---- 2) 逐条飞线：用**最新几何**评分选路径，画完立即更新本地几何 ----
    const picks: RouteResult['picks'] = [];
    const seenNets = new Set<string>();
    let traces = 0;
    let failed = 0;

    // `onLayer` 默认用主层；双面板时第二遍会传 2（Bottom）
    const drawSeg = async (
      net: string,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      onLayer = layer,
      /** 线宽。细间距封装会用更细的线重试，所以要能覆盖默认值 */
      wOverride?: number,
    ): Promise<boolean> => {
      if (Math.abs(x2 - x1) < 0.01 && Math.abs(y2 - y1) < 0.01) return true;
      const r = await invoke<{ ok: boolean; layerIssue?: string }>(sessionId, `
        ${TWO_LAYER_GUARD_JS}
        try {
          await eda.pcb_PrimitiveLine.create(${JSON.stringify(net)}, ${onLayer},
            ${x1}, ${y1}, ${x2}, ${y2}, ${wOverride ?? width});
          return { ok: true };
        } catch (e) { return { ok: false }; }
      `, { cliPath: cli, timeoutMs: 60_000, retries: 0 });
      if (r.value?.layerIssue) throw Error(r.value.layerIssue);
      if (r.value?.ok) {
        // 立刻并入本地几何，让后续飞线的评分看到它。
        // 字段名对齐内部 `Geom` 类型：net / layer / width（**不是** GeomLine 的 netName/layerId）
        geom.lines.push({ net, layer: onLayer, width, x1, y1, x2, y2 });
        traces++;
        return true;
      }
      return false;
    };

    /** 打一个过孔（把顶层和底层连起来），**先查冲突**。
     *
     * 踩过的坑：飞线端点有时候正好落在**别人焊盘**的位置上（实测 GND 的
     * 一条飞线终点坐标 = U1.1(VBUS) 焊盘中心），照着端点打过孔就等于
     * 在 VBUS 焊盘上钻一个 GND 孔 —— 直接短路。
     * 所以打孔前必须确认这个位置没有被异网络的焊盘占住。
     */
    /** 本次布线已放过的过孔。**必须记下来**——原来只查焊盘、不查自己刚打的孔，
     *  实测 cluster 布局排紧后有块板换了 14 次层，过孔互撞出 3 个 DRC_VIA_VIA，
     *  而 placeVia 一声不响全放行了（板子直接短路）。 */
    const placedVias = [];

    const viaBlocked = (net: string, x: number, y: number): string | null => {
      for (const p of geom.pads) {
        if (p.net && p.net === net) continue;         // 自己网络的焊盘：连通是目的
        // **这里刻意不含 clearance**（只判「铜皮不重叠」），原因是实测数据：
        //
        //   含 clearance:  剩 2 | **0 孔** | PAD_TRACE 6 | SPACING 0
        //   不含 clearance: 剩 2 | 4 孔  | PAD_TRACE 2 | SPACING 3
        //
        // 加 clearance 后过孔几乎全被拒（0 孔），换层彻底失效，
        // 走线只能挤在单层里穿过密引脚区 → 压焊盘从 2 处涨到 6 处。
        // 两边 DRC 都是报 PAD_TRACE，但**少的是更好的**。
        //
        // 这是真实的物理权衡：Type-C 焊盘间隙只有 ~7.9mil，
        // 既要过孔离焊盘 5.9mil、又要单层走得通，这块板根本做不到。
        // 所以保留「允许过孔贴近但铜皮不重叠」，把间距不足如实交给 DRC 报。
        if (
          Math.abs(p.x - x) < p.hw + viaDia / 2 &&
          Math.abs(p.y - y) < p.hh + viaDia / 2
        ) {
          return `${p.net || '(无名)'}@(${Math.round(p.x)},${Math.round(p.y)})`;
        }
      }
      // 已放的过孔也要查：**不只不能重叠，还要留够间距**。
      // 踩过的坑：判据写成 `d < viaDia`，只保证「不叠」。
      // 于是两个孔径 24mil 的孔相距 25mil 能放行，但 DRC 算出来
      // 间距 = 25 - 24 = 1mil < 5.9mil（0.15mm）→ 报 DRC_TRACE_SPACING。
      // router 说「过了」、DRC 说「不过」，两边判据不一致，Agent 会一直重试。
      // 正确判据：孔心距 >= 孔径 + 要求的间距。
      for (const v of placedVias) {
        if (v.net === net) continue; // 同网过孔本来就该连
        const d = Math.hypot(v.x - x, v.y - y);
        if (d < viaDia + clearanceMil) {
          return `已放过孔 ${v.net}@(${Math.round(v.x)},${Math.round(v.y)})（孔心距 ${d.toFixed(1)} < ${(viaDia + clearanceMil).toFixed(0)}）`;
        }
      }

      // **还要查已有走线。**
      // DRC 把过孔当成一条 `width = viaDia` 的伪线塞进 geom.lines 一起算间距，
      // 所以「过孔离别人走线太近」同样会报 DRC_TRACE_SPACING。
      // 原来这里完全不看走线，于是 router 放行的孔被 DRC 一举报错。
      for (const ln of geom.lines) {
        if (ln.net && ln.net === net) continue;
        // 点到线段距离（几何里最常用的那个公式）
        const vx = ln.x2 - ln.x1;
        const vy = ln.y2 - ln.y1;
        const wx = x - ln.x1;
        const wy = y - ln.y1;
        const len2 = vx * vx + vy * vy;
        let t = len2 > 0 ? (wx * vx + wy * vy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        const px = ln.x1 + vx * t;
        const py = ln.y1 + vy * t;
        const d = Math.hypot(x - px, y - py);
        // 边到边 = 中心距 - 孔半径 - 线半宽
        const edgeGap = d - viaDia / 2 - (ln.width ?? width) / 2;
        if (edgeGap < clearanceMil) {
          return `${ln.net || '(无名)'} 走线（边距 ${edgeGap.toFixed(1)} < ${clearanceMil}）`;
        }
      }
      return null;
    };

    const placeVia = async (net: string, x: number, y: number): Promise<boolean> => {
      const conflict = viaBlocked(net, x, y);
      if (conflict) {
        // 宁可这个过孔不打（那一段换层走线就白布了），也不能打出短路
        viaConflicts.push(`${net}@(${Math.round(x)},${Math.round(y)}) 撞上 ${conflict}`);
        return false;
      }
      const r = await invoke<{ ok: boolean; layerIssue?: string }>(sessionId, `
        ${TWO_LAYER_GUARD_JS}
        try {
          await eda.pcb_PrimitiveVia.create(${JSON.stringify(net)}, ${x}, ${y}, ${viaHole}, ${viaDia});
          return { ok: true };
        } catch (e) { return { ok: false }; }
      `, { cliPath: cli, timeoutMs: 60_000, retries: 0 });
      if (r.value?.layerIssue) throw Error(r.value.layerIssue);
      if (r.value?.ok) {
        vias++;
        placedVias.push({ net, x, y }); // 记下来，后面打孔要避开
        // 过孔是双面连接点：两层都算「已有铜」，后续布线要避让
        geom.lines.push({ net, layer: 1, width: viaDia, x1: x, y1: y, x2: x, y2: y });
        geom.lines.push({ net, layer: 2, width: viaDia, x1: x, y1: y, x2: x, y2: y });
        return true;
      }
      return false;
    };

    let skippedByNet = 0;
    let vias = 0;
    const viaConflicts: string[] = [];

    // ---- 可制造性预检：是不是物理上就布不下 ----
    //
    // 实测踩过的死局：SOP 封装引脚 pitch 只有 37.4mil，
    // 而 U1.2(GND) 焊盘高 39.4mil、障碍带再外扩 18mil →
    // 它的障碍范围完全盖住了旁边的 U1.1(VBUS) 引脚位置。
    // 这时无论 A* 怎么绕都出不去：起点自己被别人的障碍包住了。
    // router 会 snap 到最近空格硬走，结果画出一条穿过 U1.2 的线（真短路）。
    //
    // 与其硬布出废板，不如**提前算出来并明确告知**：
    // 这块板的引脚太密，单层 10mil 线布不通，要减线宽或上双面板。
    const confPins: string[] = [];
    const padClearEdge = clearanceMil + width;
    for (const a of geom.pads) {
      if (!a.net) continue;
      for (const b of geom.pads) {
        if (a === b) continue;
        if (b.net && b.net === a.net) continue;
        // b 的障碍带是否覆盖 a 的中心
        const coveredX = Math.abs(b.x - a.x) < b.hw + padClearEdge;
        const coveredY = Math.abs(b.y - a.y) < b.hh + padClearEdge;
        if (coveredX && coveredY) {
          const tag = `${a.net}@(${Math.round(a.x)},${Math.round(a.y)})`;
          if (!confPins.includes(tag)) confPins.push(tag);
        }
      }
    }
    const tooDense = confPins.length > 0;
    // **盘中孔如实报告，不做自动规避。**
    //
    // 试过「把过孔从焊盘中心挪到外侧 + 补一小段线」，确实把盘中孔降到 0，
    // 但代价是换层线大量失败、退回单层后压焊盘，PAD_TRACE 从 0 涨到 4~7。
    // **短路是废板，盘中孔只是加钱**——不能为了次要指标牺牲主要指标。
    // 所以这里只统计并告知，具体怎么处理交给下游判断（用户/工厂工艺）。
    {
      const onPad = placedVias.filter((v) =>
        geom.pads.some(
          (pd) => pd.net === v.net &&
            Math.abs(pd.x - v.x) <= pd.hw && Math.abs(pd.y - v.y) <= pd.hh,
        ),
      );
      if (onPad.length > 0) {
        warnings.push(
          `${onPad.length}/${placedVias.length} 个过孔落在同网络焊盘中心（盘中孔）。` +
            '现在能连通，但下单时要说明**塞孔/树脂填充工艺**，否则按普通工艺报价或直接不做。' +
            '想避免的话：增大布局 gap 让焊盘之间有空间，或用 eda_pcb_layout 重排后重布',
        );
      }
    }
    if (viaConflicts.length > 0) {
      warnings.push(
        `**${viaConflicts.length} 个过孔位置被别的网络焊盘占住，已跳过不下**（否则会短路）：` +
          viaConflicts.slice(0, 4).join('；') +
          '。这些换层走线需要人工补孔，或者调整器件位置',
      );
    }
    if (tooDense) {
      // 不阻止布线（也许能勉强绕开一部分），但先把话说清楚
      // —— 下面会把它变成 warnings，并在 DRC 侧体现
      console.error(
        `[route] 引脚密度警告：${confPins.length} 个引脚落在异网络焊盘的障碍带内 —— ${confPins.slice(0, 4).join(' ')}`,
      );
    }
    // ---- 分层布线 ----
    //
    // 引脚密集时单层物理上布不下（SOP pitch 37.4mil，焊盘 39.4mil，
    // 光焊盘障碍带就把邻脚盖住了）。双面板是第一轮的失败项换到另一层再试，
    // 成功的话在两端各打一个过孔把两层连起来。
    const failedByLayer: Ratline[] = [];
    const layerPlan = dualLayer ? routeLayers : [layer];
    for (let layerIdx = 0; layerIdx < layerPlan.length; layerIdx++) {
      const activeLayer = layerPlan[layerIdx]!;
      const isFallbackRound = layerIdx > 0;
      // 第二轮只处理第一轮没布通的
      const todo = isFallbackRound ? failedByLayer.splice(0) : ratlines;

    for (const rl of todo) {
      const net = rl.net;
      if (net) seenNets.add(net);
      if (net && skipSet.has(net)) {
        skippedByNet++;
        picks.push({ net, path: 'L-then-V', cost: -1 } as never);
        continue;
      }

      if (style === 'straight') {
        const ok = await drawSeg(net, rl.x1, rl.y1, rl.x2, rl.y2, activeLayer);
        if (!ok) failed++;
        picks.push({ net, path: 'straight', cost: 0 });
        continue;
      }

      // L 形两条候选（作为 A* 的兜底，也便于对比）
      const costA =
        segCost(rl.x1, rl.y1, rl.x2, rl.y1, net, activeLayer, geom) +
        segCost(rl.x2, rl.y1, rl.x2, rl.y2, net, activeLayer, geom);
      const costB =
        segCost(rl.x1, rl.y1, rl.x1, rl.y2, net, activeLayer, geom) +
        segCost(rl.x1, rl.y2, rl.x2, rl.y2, net, activeLayer, geom);

      if (useAstar) {
        // A* 网格寻路：障碍 = 其他网络的焊盘 + 已有走线（含本轮刚画的）
        const res = routeOnGrid({
          start: { x: rl.x1, y: rl.y1 },
          end: { x: rl.x2, y: rl.y2 },
          net,
          // 注意：`geom` 是 route 内部的 `Geom` 类型（字段 hw/hh/net/layer），
          // **不是** extract 的 `GeomPad`（那是 w/h/netName/layerId）。
          // 两者字段名不同，混用会得到 undefined → 障碍尺寸 NaN → 布线不再避让。
          // **只把同一层的线当障碍**：底层的走线不该挡住顶层布线。
          traces: geom.lines.filter((l) => l.layer === activeLayer).map((l) => ({ x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, net: l.net })),
          // **焊盘障碍也要按层过滤。**
          //
          // 踩过的坑：一开始这里传全部焊盘，结果双面板换层**完全无效**（过孔 0、0 段）。
          // 原因：SOP/QFN 这类 SMD 器件的焊盘只在顶层有铜，
          // 底层布线时把它们也当障碍，等于换了个层还在同一堆障碍里打转。
          // 实测 route 第二轮返回「3 条飞线 → 3 条，0 段」。
          //
          // 通孔器件（THT）的焊盘底层也是有铜的，但那种情况下
          // 走线连到自己的焊盘本来就该豁免，不加障碍反而是对的。
          pads: geom.pads
            .filter((p) => p.layer === activeLayer || dualLayer === false)
            .map((p) => ({ x: p.x, y: p.y, w: p.hw * 2, h: p.hh * 2, net: p.net })),
          bounds,
          step: gridStep,
          clearance: clearanceMil,
          width,
          maxNodes: 120_000,
        });
        // **细间距自适应：布不通就换更细的线再试。**
        //
        // Type-C 这类封装的焊盘间隙只有 ~7.9mil（0.5mm pitch、0.3mm 焊盘）。
        // 默认 10mil 线宽 + 8mil 间距要求 18mil 的通道 —— 物理上放不下，
        // 硬布只会擦着邻焊盘走，产出短路。
        // 真实做法就是降线宽：6mil 线 + 6mil 间距，7.9 > 6 勉强能出去。
        let usable = res;
        let usedWidth = width;
        if (!res.path) {
          // **只试一档细线。**
          // 试两档（7mil、6mil）能把 PAD_TRACE 压到 0，但每条失败线都要跑两次 A*，
          // 实测整轮从 20s 涨到 91s，已经逼近 invoke 的 90s 超时线。
          // 只试 6mil（嘉立创标准工艺下限 5mil，6mil 留余量）——收益大头在这一档。
          for (const thin of [Math.max(6, width - 4)].filter((w) => w < width)) {
            const retry = routeOnGrid({
              start: { x: rl.x1, y: rl.y1 },
              end: { x: rl.x2, y: rl.y2 },
              net,
              traces: geom.lines.filter((l) => l.layer === activeLayer).map((l) => ({ x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, net: l.net })),
              pads: geom.pads
                .filter((pd) => pd.layer === activeLayer || dualLayer === false)
                .map((pd) => ({ x: pd.x, y: pd.y, w: pd.hw * 2, h: pd.hh * 2, net: pd.net })),
              bounds,
              // **网格保持原步长。**
              // 试过细化到 5/6mil 来满足「6mil 线 + 5.9mil 间距 → 中心距 11.9mil」，
              // 理论上更对，但实测代价不可接受：单次布线 20s → 74s，
              // 而且会因为格数爆掉 maxNodes 直接返回空（ratlinesAfter 变成 undefined）。
              // 所以这里只降线宽/间距，网格不动 —— 代价是可能剩几处 SPACING 擦边，
              // 交给 review 如实报出来，比「跑 74 秒还拿不到结果」强。
              step: gridStep,
              clearance: Math.min(clearanceMil, thin),
              width: thin,
              // **节点上限要给小。**
              // 细线重试是「10mil 已经布不通了」之后的兜底，能通的话路径通常很短；
              // 给 12 万节点会让它在大范围里穷搜，实测整轮耗时冲到 117s（超过 invoke 90s 超时）。
              // 3 万节点：够走一条短扇出，布不通就快速失败，交给 review 如实报告。
              maxNodes: 30_000,
            });
            if (retry.path && retry.path.length >= 2) {
              usable = retry;
              usedWidth = thin;
              break;
            }
          }
        }

        if (usable.path && usable.path.length >= 2) {
          let ok = true;
          for (let i = 0; i + 1 < usable.path.length; i++) {
            const a = usable.path[i]!;
            const b = usable.path[i + 1]!;
            // drawSeg 内部已把成功的线段并入 geom.lines（供后续飞线避让），
            // 这里不要重复 push，否则同一段会被算两次障碍。
            if (!(await drawSeg(net, a.x, a.y, b.x, b.y, activeLayer, usedWidth))) ok = false;
          }
          if (!ok) { failed++; }
          else if (isFallbackRound) {
            // **换层布线必须在两端打过孔。**
            // 底层走线如果不打孔，SMD 焊盘（只在顶层有铜）根本没连上——
            // 飞线会「看起来消失了」但实际是断路。
            await placeVia(net, rl.x1, rl.y1);
            await placeVia(net, rl.x2, rl.y2);
          }
          picks.push({ net, path: 'astar', cost: usable.path.length });
          continue;
        }
        // A* 找不到 → 若还有下一层可换，记下来交给下一轮；否则才退回 L 形
        if (isFallbackRound === false && dualLayer) {
          failedByLayer.push(rl);
          picks.push({ net, path: 'astar', cost: -2 });
          continue;
        }
        picks.push({ net, path: costA <= costB ? 'H-then-V' : 'V-then-H', cost: Math.min(costA, costB) + 1000 });
      } else {
        picks.push({ net, path: costA <= costB ? 'H-then-V' : 'V-then-H', cost: costA <= costB ? costA : costB });
      }

      const useA = costA <= costB;
      const ok = useA
        ? (await drawSeg(net, rl.x1, rl.y1, rl.x2, rl.y1, activeLayer)) && (await drawSeg(net, rl.x2, rl.y1, rl.x2, rl.y2, activeLayer))
        : (await drawSeg(net, rl.x1, rl.y1, rl.x1, rl.y2, activeLayer)) && (await drawSeg(net, rl.x1, rl.y2, rl.x2, rl.y2, activeLayer));
      if (!ok) { failed++; }
      else if (isFallbackRound) {
        // **L 形兜底也必须打过孔。**
        // 实测踩过：第二轮 A* 失败走 L 形，L 形成了但没打孔 ——
        // 飞线在图上「消失」了（引擎认为连通），实际底层走线和顶层焊盘之间
        // 没有任何电气连接，板子是断的。这种假成功比直接失败更危险。
        await placeVia(net, rl.x1, rl.y1);
        await placeVia(net, rl.x2, rl.y2);
      }
    }

    // 换层轮：本层布完还有失败的（且没有下一层了）→ 记失败
    if (failedByLayer.length > 0 && layerIdx === layerPlan.length - 1) {
      failed += failedByLayer.length;
      failedByLayer.length = 0;
    }
    } // 结束 layerPlan 循环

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
    const astarCount = picks.filter((p) => p.path === 'astar').length;
    if (astarCount > 0) {
      warnings.push(`${astarCount} 条飞线用 A* 网格寻路绕行（其余用 L 形兜底）`);
    }
    // 不要仅凭画线前的 cost 就断言"会冲突"——那时几何还没包含本轮画的线，
    // 会与实际结果不一致（实测 DRC 0 错误但警告说"冲突"）。
    // 真正的判据是随后的 eda_review。
    if (highCost > 0) {
      warnings.push(
        `${highCost} 条飞线在评分时已存在障碍，可能绕行较长。以 eda_review({scope:"pcb"}) 的 DRC 结果为准。`,
      );
    }

    // **`failed` 只数「这一轮尝试了但失败」的网络，不代表全部连通。**
    // 实测踩过：Type-C 场景返回 failed:0 但 ratlinesAfter:9 ——
    // 调用方看到 failed 为 0 就以为板子布通了，其实还剩 9 条飞线。
    // 所以必须单独给出「未布通」的明确信号，并且不要把这种情况说成成功。
    const ratlinesBefore = prep.value.ratlines.length;
    const remaining = after;
    const complete = remaining === 0;

    // **布线后做一次精确间距校验。**
    // 网格 A* 是按格子中心算距离的，实际线段可能擦得更近——于是 router 认为合规，
    // DRC 却报 DRC_TRACE_SPACING（实测每块板 2~5 条）。给 expand 加余量行不通：
    // 试过 step/4 和 step/2，都会把本来能绕的窄通道堵死。
    //
    // 所以这里改用**精确几何复核**：用与 DRC 相同的线段距离公式算一遍，
    // 把「可能要修」的段提前告诉 Agent，而不是等 review 才发现。
    const spacingRisks: string[] = [];
    {
      const { lineLineDistance } = await import('../kernel/checker/geometry.ts');
      const lines = geom.lines.filter((l) => (l.width ?? 0) < viaDia); // 排除过孔的伪线
      const seen = new Set<string>();
      for (let i = 0; i < lines.length && spacingRisks.length < 8; i++) {
        for (let j = i + 1; j < lines.length; j++) {
          const a = lines[i]!;
          const b = lines[j]!;
          if (a.layer !== b.layer) continue;
          if (a.net && b.net && a.net === b.net) continue;
          const d = lineLineDistance(
            { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width ?? width, netName: a.net, layerId: a.layer },
            { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, width: b.width ?? width, netName: b.net, layerId: b.layer },
          );
          if (d >= clearanceMil) continue;
          const key = `${a.net ?? '?'}|${b.net ?? '?'}|${Math.round(Math.min(a.x1, b.x1) / 50)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          spacingRisks.push(
            `${a.net ?? '?'} 与 ${b.net ?? '?'} 在 (${Math.round(a.x1)},${Math.round(a.y1)}) 附近边距仅 ${d.toFixed(1)}mil < ${clearanceMil}`,
          );
          if (spacingRisks.length >= 8) break;
        }
      }
    }

    // **密度导致的剩余飞线：要明确说「重试没用」，并给出「什么时候该接受」。**
    // 实测两件事：
    //  ① Agent 拿到「剩 1 条」会再调一次 route，白费一步；
    //  ② 更糟的是它会去改布局/改线宽，结果把 **剩 3 条弄成剩 7 条**——
    //     因为重新布局会清掉已布好的走线，之前 16 段的成果全丢。
    // 所以这里不只说「别重试」，还要说「什么时候可以收手」。
    // **走线压焊盘**的精确复核（不同网络 = 短路，比间距问题严重）。
    // 网格 A* 把焊盘当"加 expand 的矩形"避让，但实际线段可能擦过。
    // 实测 DRC 会报 DRC_PAD_TRACE × 4~6，而 router 一无所知，
    // Agent 只能「布线 → review → 报错 → 改 → 重布」地循环。
    const padHits: string[] = [];
    {
      const { padLineDistance } = await import('../kernel/checker/geometry.ts');
      const seen = new Set<string>();
      // **注意字段名**：这里的 geom.pads 是 route 内部类型
      // { net, layer, x, y, hw, hh }，**没有 num，也没有 w/h**；
      // 而 padLineDistance 要的 GeomPad 是 { num, netName, layerId, w, h, shape }。
      // 两套类型字段名完全不同，直接传会拿到 undefined（焊盘编号显示成 "?"）。
      // 这是 HANDOFF 里记过的坑，这里必须显式映射。
      for (const ln of geom.lines) {
        if ((ln.width ?? 0) >= viaDia) continue; // 跳过过孔伪线（由 viaBlocked 管）
        for (const pad of geom.pads) {
          if (pad.layer !== ln.layer) continue;
          if (pad.net && ln.net && pad.net === ln.net) continue; // 同网络是连通，不是短路
          const padLabel = `(${Math.round(pad.x)},${Math.round(pad.y)})`;
          const d = padLineDistance(
            {
              num: padLabel,
              netName: pad.net ?? '',
              layerId: pad.layer,
              x: pad.x,
              y: pad.y,
              w: pad.hw * 2,
              h: pad.hh * 2,
              shape: 'RECT',
            },
            {
              x1: ln.x1, y1: ln.y1, x2: ln.x2, y2: ln.y2,
              width: ln.width ?? width,
              netName: ln.net,
              layerId: ln.layer,
            },
          );
          if (d > 0) continue; // 相交或重叠才算压上
          const key = `${ln.net ?? '?'}|${padLabel}`;
          if (seen.has(key)) continue;
          seen.add(key);
          padHits.push(`${ln.net ?? '?'} 的走线压在 ${pad.net || '无名'} 焊盘 ${padLabel} 上`);
          if (padHits.length >= 6) break;
        }
        if (padHits.length >= 6) break;
      }
    }

    // 先报最短路的短路风险
    if (padHits.length > 0) {
      warnings.push(
        `**⛔ ${padHits.length} 处走线压在异网络焊盘上（短路，绝不能下单）**：` +
          padHits.slice(0, 3).join('；') +
          (padHits.length > 3 ? ` …共 ${padHits.length} 处` : '') +
          '。处理：`eda_pcb_layout({engine:"cluster",gap:120})` 拉开器件后重布，' +
          '或减小线宽/间距（widthMil:6, clearanceMil:6）',
      );
    }

    // 再把精确复核出的间距风险报出来（这是 DRC 一定会挑的）
    if (spacingRisks.length > 0) {
      // **区分「短路」和「间距紧张」——两者严重性差一个量级。**
      // 实测出现过 `边距 0.0mil`：那不是间距不足，是两条不同网络的走线重叠 = 短路。
      // Agent 需要知道该优先处理哪个，而不是一视同仁。
      const shorts = spacingRisks.filter((r) => /边距仅 0\.0mil|边距仅 -/.test(r));
      if (shorts.length > 0) {
        warnings.push(
          `**⛔ 发现 ${shorts.length} 处走线重合（不同网络叠在一起 = 短路，比间距问题严重得多）**：` +
            shorts.slice(0, 3).join('；') +
            '。这块板**绝不能下单**。优先处理：减小线宽/间距重布（widthMil:6, clearanceMil:6），' +
            '或者 eda_pcb_layout({engine:"cluster",gap:120}) 拉开器件再重布',
        );
      }
      const gaps = spacingRisks.filter((r) => !/边距仅 0\.0mil|边距仅 -/.test(r));
      if (gaps.length > 0) {
        warnings.push(
          `**精确复核发现 ${gaps.length} 处边距偏小**（router 按格子中心算，实际线段更近）：` +
            gaps.slice(0, 3).join('；') +
            (gaps.length > 3 ? ` …共 ${gaps.length} 处` : '') +
            '。这些很可能被 eda_review 判 DRC_TRACE_SPACING。' +
            '处理：减小线宽/间距重布（widthMil:6, clearanceMil:6），或拉开器件间距',
        );
      }
    }

    if (tooDense && remaining > 0) {
      warnings.push(
        `**剩下这 ${remaining} 条，重试 eda_pcb_route 不会有改善**——` +
          '它们是「引脚被异网络焊盘的禁布区包住」，是布局层面的死结（Type-C/密引脚封装常见）。' +
          '**任何非零飞线都不能进入制造流程**。有明确证据时可试一次 ' +
          '`eda_pcb_layout({engine:"cluster",gap:120})` 或减小线宽/间距；' +
          '仍然未布通就停止重试，保留结果并交人工补线或重新设计。' +
          '若刚为 GND 设置了 skipNets，可以按计划铺铜，但必须随后用 `eda_pcb_status` 读到实际 0 飞线。',
      );
    }

    if (tooDense) {
      // **文案必须区分单层/双面板**——实测用着双面板却报「单层布不通」，
      // Agent 会以为再调一次就能换层解决，白试一轮（实测 route[27] 0 段）。
      const layerText = dualLayer ? '双面板（顶层+底层都已用上）' : '单层';
      const exits = dualLayer
        ? `出路：① 减小线宽（当前 ${width}mil，可试 6mil）② 减小间距（当前 ${clearanceMil}mil）` +
          `③ **加大板框并拉开器件间距**（首选，多脚器件挤在一起是根本原因）④ 手工补这几条`
        : `出路：① **改用双面板**（layers:[1,2]）② 减小线宽（可试 6mil）③ 加大板框并拉开器件间距`;
      warnings.push(
        `**引脚太密，${layerText}布不通**：${confPins.length} 个引脚被异网络焊盘的禁布区包住` +
          `（${confPins.slice(0, 4).join('、')}…）。` +
          `当前线宽 ${width}mil + 间距 ${clearanceMil}mil 在这块板放不下。` +
          exits,
      );
    }
    if (!complete) {
      // 「零进展」要给最强信号：一条都没布通说明当前布局根本无解，重试毫无意义。
      // 实测 Agent 在 route[27] 拿到 0 段之后还是又调了一次 route（步骤 34），
      // 白烧一步。必须把「别重试，去改布局」说死。
      const noProgress = traces === 0 && ratlinesBefore === remaining;
      warnings.push(
        noProgress
          ? `**这次一条都没布通**（${remaining} 条飞线原样不动）——` +
            '说明当前布局下无解，**再调一次 eda_pcb_route 也不会好**。' +
            '必须改布局：eda_pcb_layout({gap:100}) 拉开器件，或 eda_pcb_outline 加大板框，再重新布线'
          : `**板子没有布通**：还剩 ${remaining} 条飞线（开始 ${ratlinesBefore} 条，本次布通 ${ratlinesBefore - remaining} 条）。` +
            `在${dualLayer ? '双面板' : '单层'}下器件密集/引脚多时就是这个结果——` +
            '加大板框、拉开器件间距，或者接受这部分需要手工补线。**不要把这块板直接下单**',
      );
    }

    return {
      ok: true,
      data: {
        ratlinesBefore,
        ratlinesAfter: after,
        /** 是否全部布通（false 说明板子还不能直接制造） */
        complete,
        traces,
        nets: [...seenNets],
        failed,
        layer,
        usedLayers: layerPlan,
        vias,
        widthMil: width,
        picks,
        warnings,
        /** 精确复核出的「边距不足」段落（route 认为过、DRC 可能会报） */
        ...(spacingRisks.length ? { spacingRisks } : {}),
        ...(padHits.length ? { padShortRisks: padHits } : {}),
        hint: complete
          ? '全部飞线已布通。用 eda_review({scope:"pcb"}) 再确认 DRC'
          : after > 0
            ? `⚠ 还有 ${remaining} 条飞线未布通。先复核或人工处理，读到 0 飞线前不能进入制造流程`
            : '⚠ 飞线数量未核实。先调用 eda_pcb_status 回读，未知值不能当作布通',
      } satisfies RouteResult,
    };
  } catch (err) {
    return toolFailure(err, 'PCB_ROUTE_FAILED');
  }
}
