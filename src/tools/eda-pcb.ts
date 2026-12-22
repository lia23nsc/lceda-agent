/**
 * PCB 工作流：原理图 → PCB 同步、自动布局、自动布线。
 *
 * 全部走官方 API，实测结论：
 *  · `pcb_Document.importChanges(schUuid, true)` —— **可用**，实测把原理图器件同步到 PCB（含封装与焊盘）
 *  · `pcb_Document.autoLayout()` —— 调用成功，但**单器件无参考效果**；需多器件 + 板框才看得出
 *  · `pcb_Document.autoRouting(props?)` —— 阻塞最多 900s（内部硬上限，CLI 的 --timeout 盖不住）
 *
 * ⚠️ 已知不可用（当前客户端 4.1.126 / HALF_OFFLINE 实测）：
 *  · `pcb_MathPolygon.createPolygon(...)` 各种入参格式都返回 undefined
 *  · `pcb_PrimitivePolyline.create(...)` / `pcb_PrimitiveLine.create(...)` 抛内部错误
 *    （`Cannot read properties of undefined (reading 'primitiveId')`）
 *  · 因此**板框暂时画不了**，Gerber 缺外形层，还不能真正下单。
 *    详见 HANDOFF 第六节坑表。
 *
 * 关键前提：所有 PCB API 前必须 `openDocument(pcbUuid)` + `waitForDocumentReady`，
 * 官方明确警告「不要在文档未就绪时发起读写，会静默失败或 create 挂起」。
 */

import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import { TWO_LAYER_GUARD_JS } from '../lceda/pcb-layers.ts';
import { pickBoard, BOARD_LIST_JS } from '../lceda/pcb-resolve.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  boardName?: string;
  schematicUuid?: string;
};

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

export { parseProtelNetlist } from '../lceda/schematic-netlist.ts';
import { parseProtelNetlist } from '../lceda/schematic-netlist.ts';

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

export type PcbActionResult = {
  pcbName: string;
  pcbUuid: string;
  /** 操作前 / 后的 PCB 元件数 */
  before: number;
  after: number;
  /** 元件位号 */
  designators: string[];
  /** 板框图元数（0 表示没有板框，Gerber 缺外形层） */
  outlineCount: number;
  /** 按原理图网表修正了多少个焊盘网络 */
  netFixed?: number;
  /** official=用编辑器网表修正（权威）/ intent=用我们声明的网表 */
  netSource?: string;
  /** 本次清掉的旧走线段数 */
  removedTraces?: number;
  /** PCB 上实际存在的网络名 */
  pcbNets?: string[];
  /** 操作耗时（毫秒） */
  ms: number;
  /** 重叠消除时推开的元件数 */
  spread?: number;
  warnings: string[];
};

/**
 * 原理图 → PCB 同步。
 *
 * 依赖 Board 关联：原理图必须属于某个 Board，且该 Board 有 PCB。
 * 没有这个三方关联时 `importChanges` 静默返回 false（不是报错），
 * 所以这里会先检查关联再动手。
 */
export async function edaPcbSync(
  input: { schematicUuid?: string; resetTraces?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '还没有工程上下文，先调用 eda_project' } };
    }
    const cli = cliPath();
    const t0 = Date.now();
    // 默认清掉旧走线：不清会不断叠加（实测三轮 DRC 违规 83→133→198）
    const resetTraces = input.resetTraces !== false;

    // ---- 先读官方网表（必须在切到 PCB 之前，因为 getNetlistFile 要原理图激活）----
    // 解析放 Node 侧：正则放进模板字符串会被转义破坏（实测报过
    // "Invalid regular expression: missing /" 和 "Unexpected token '?'"）。
    const officialNets = await (async (): Promise<Array<{ name: string; pins: string[] }>> => {
      try {
        const nr = await invoke<{ nets?: Array<{ name: string; pins: string[] }>; err?: string }>(
          st.sessionId,
          `const wantSch = ${JSON.stringify(input.schematicUuid ?? '')} || ${JSON.stringify(st.schematicUuid ?? '')};
           const p = await eda.dmt_Project.getCurrentProjectInfo();
           let t = null;
           for (const d of (p.data || [])) {
             const s = d.schematic;
             if (!s) continue;
             if (!wantSch || s.uuid === wantSch || s.name === ${JSON.stringify(st.schematicName ?? '')}) { t = s; break; }
           }
           if (!t) return { err: 'not found' };
           const page = (t.page || [])[0];
           if (!page) return { err: 'no page' };
           await eda.dmt_EditorControl.openDocument(page.uuid);
           await eda.dmt_EditorControl.waitForDocumentReady(page.uuid, 20000);
           try { await eda.sch_Document.waitForAllDocsConsistent(); } catch (e) {}
           const f = await eda.sch_ManufactureData.getNetlistFile('syncnl', 'Protel2');
           const txt = await f.text();
           return { nets: [], raw: String(txt) };`,
          { cliPath: cli, timeoutMs: 90_000 },
        );
        const raw = (nr.value as { raw?: string } | undefined)?.raw ?? '';
        return parseProtelNetlist(raw);
      } catch {
        return [];
      }
    })();
    const intentNets = ((ctx.session.state.design as { eda?: { intent?: { nets: Array<{ name: string; pins: string[] }> } } } | null)
      ?.eda?.intent?.nets ?? []).map((n) => ({ name: n.name, pins: n.pins ?? [] }));
    const effectiveNets = officialNets.length > 0 ? officialNets : intentNets;
    const effectiveNetSource = officialNets.length > 0 ? 'official' : intentNets.length > 0 ? 'intent' : 'none';

    // ---- 先在 Node 侧决定「同步到哪块 PCB」 ----
    //
    // 以前这里写的是：只要上下文里没有原理图 uuid，就取第一块同时有原理图和 PCB 的板。
    // 工程里有多块板时就会选到别的板，把旧器件带进来（实测原理图 2~3 个器件、PCB 上 6 个）。
    // 现在统一走 pickBoard：优先选原理图对得上的那块，uuid 和名字都对不上才退回。
    const wantSch = input.schematicUuid || st.schematicUuid || '';
    const wantSchName = st.schematicName || '';
    const blist = await invoke<unknown[]>(st.sessionId, BOARD_LIST_JS, { cliPath: cli, timeoutMs: 60_000 }).catch(() => null);
    const picked = pickBoard((blist?.value ?? []) as never, wantSch, wantSchName);
    if (!picked.ok) {
      return {
        ok: false,
        error: { code: 'PCB_SYNC_FAILED', message: '工程里没有 PCB 文档', fixHint: '先用 eda_project 新建设计（会同时建原理图、PCB 和 Board）' },
      };
    }
    const wantPcb = String(picked.board.pcb?.uuid ?? '');

    const r = await invoke<{
      ok: boolean;
      reason?: string;
      pcbName?: string;
      pcbUuid?: string;
      before?: number;
      after?: number;
      designators?: string[];
      outlineCount?: number;
      netFixed?: number;
      removedTraces?: number;
      pcbNets?: string[];
      imported?: string;
    }>(st.sessionId, `
      // 1) 找 Board：按 Node 侧 pickBoard 选定的 PCB uuid，不再各写一套
      const __wantPcb = ${JSON.stringify(wantPcb)};
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      let board = null;
      for (const b of (boards || [])) {
        if (b && b.pcb && b.schematic && String(b.pcb.uuid) === __wantPcb) { board = b; break; }
      }
      if (!board) {
        return { ok: false, reason: '没有同时关联原理图和 PCB 的 Board（importChanges 会静默失败）' };
      }

      // 2) 激活 PCB 并等就绪（不 waitForDocumentReady 会静默失败）
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, reason: 'PCB 文档未就绪（waitForDocumentReady 超时）' };
      ${TWO_LAYER_GUARD_JS}

      const before = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])).length;

      // 清掉上次同步/布线留下的走线。
      // 不清的话每轮都会往上叠加：实测同一个 PCB 连跑三次 e2e，
      // DRC 间距违规从 83 → 133 → 198 一路涨，因为旧走线一直在。
      // 只删启用铜层上的走线，保留板框和丝印。
      let removedTraces = 0;
      if (${resetTraces}) {
        try {
          const oldLines = (await eda.pcb_PrimitiveLine.getAll()) || [];
          const ids = oldLines.filter(l => layerEvidence.activeCopper.includes(Number(l.layer))).map(l => l.primitiveId);
          if (ids.length > 0) {
            await eda.pcb_PrimitiveLine.delete(ids);
            removedTraces = ids.length;
          }
        } catch (e) {}
      }

      // 3) 导入（force=true 跳过弹窗，等待完成）
      let imported = 'undefined', err = '';
      try {
        const res = await eda.pcb_Document.importChanges(board.schematic.uuid, true);
        imported = res === undefined ? 'undefined' : String(res);
      } catch (e) { err = String(e && e.message ? e.message : e).slice(0, 200); }
      if (err) return { ok: false, reason: 'importChanges 异常：' + err };

      await new Promise(r => setTimeout(r, 1200));

      // ---- 按网表修正焊盘网络 ----
      // importChanges 实测不可靠：3 个网络（VBUS_5V/VCC_3V3/GND）导入后，
      // PCB 上 9 个焊盘**全部**变成 GND，于是 autoRouting 无事可做（0 段走线）。
      //
      // **优先用官方网表**（sch_ManufactureData.getNetlistFile），而不是我们自己的 intent。
      // 原因：intent 里的位号是模型写下的（如 'U1.1'），而编辑器自动分配的实际位号
      // 可能是 'K1'（LDO 按 refdes 前缀规则拿到 K）。两者不一致时，
      // 按 intent 匹配会**静默跳过**一半焊盘 —— 实测 7 个焊盘只有 4 个拿到网络，
      // 而官方 DRC 说 passed（单焊盘网络不产生飞线，它查不出来）。
      //
      // 网表在 Node 侧单独读好再注入：那段解析含多个正则，
      // 放进模板字符串会被转义破坏（实测报过 "Invalid regular expression" 和
      // "Unexpected token '?'" 两种，外层都只看到「同步失败」，极难定位）。
      let netFixed = 0;
      const netSource = ${JSON.stringify(effectiveNetSource)};
      const declaredNets = ${JSON.stringify(effectiveNets)};

      if (declaredNets.length > 0) {
        const pinToNet = new Map();
        for (const n of declaredNets) {
          for (const ref of n.pins) {
            pinToNet.set(String(ref).toUpperCase(), n.name);
          }
        }
        const padsToFix = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        const compsForNet = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
        for (let ci = 0; ci < compsForNet.length; ci++) {
          const c = compsForNet[ci];
          const cid = String(c.primitiveId || '');
          const des = String(c.designator || '').toUpperCase();
          if (!cid || !des) continue;
          for (let pi = 0; pi < padsToFix.length; pi++) {
            const p = padsToFix[pi];
            if (String(p.primitiveId || '').indexOf(cid) !== 0) continue;
            const ref = (des + '.' + String(p.padNumber || '')).toUpperCase();
            const want = pinToNet.get(ref);
            if (!want) continue;
            if (String(p.net || '') === want) continue;
            try {
              await eda.pcb_PrimitivePad.modify(p.primitiveId, { net: want });
              netFixed++;
            } catch (e) {}
          }
        }
      }

      const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
      let outlineCount = 0;
      try {
        const pl = await eda.pcb_PrimitivePolyline.getAll().catch(() => []);
        outlineCount = (pl || []).filter(x => Number(x.layer) === 11).length;
      } catch (e) {}

      // 回读网络，证明修正生效
      let pcbNets = [];
      try {
        const pads2 = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        pcbNets = [...new Set(pads2.map(x => String(x.net || '')).filter(Boolean))];
      } catch (e) {}

      return {
        ok: true,
        pcbName: board.pcb.name,
        pcbUuid: board.pcb.uuid,
        before, after: comps.length,
        designators: comps.map(c => c.designator || '').filter(Boolean).slice(0, 20),
        outlineCount, imported, netFixed, netSource, pcbNets, removedTraces,
      };
    `, { cliPath: cli, timeoutMs: 180_000 });

    const v = r.value;
    if (!r.ok) console.error('[sync] invoke 失败:', JSON.stringify(r.error).slice(0, 500));
    if (!r.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_SYNC_FAILED',
          message: v?.reason ?? '同步失败',
          fixHint: '确认原理图属于某个 Board，且该 Board 已创建 PCB',
        },
      };
    }

    const warnings: string[] = [];
    if ((v.after ?? 0) === 0) warnings.push('导入后 PCB 上仍没有元件——原理图可能是空的');
    if ((v.outlineCount ?? 0) === 0) warnings.push('PCB 没有板框，Gerber 会缺外形层（当前版本板框 API 不可用）');
    if (v.imported === 'false') warnings.push('importChanges 返回 false，可能没有需要导入的变更');

    return {
      ok: true,
      data: {
        pcbName: v.pcbName,
        pcbUuid: v.pcbUuid,
        before: v.before ?? 0,
        after: v.after ?? 0,
        designators: v.designators ?? [],
        outlineCount: v.outlineCount ?? 0,
        netFixed: v.netFixed ?? 0,
        /** 焊盘网络的来源：official=编辑器网表（权威）/ intent=我们声明的 */
        netSource: v.netSource ?? 'none',
        ...(v.removedTraces ? { removedTraces: v.removedTraces } : {}),
        pcbNets: v.pcbNets ?? [],
        ms: Date.now() - t0,
        ...(v.spread !== undefined ? { spread: v.spread } : {}),
        warnings,
      } satisfies PcbActionResult,
    };
  } catch (err) {
    return toolFailure(err, 'PCB_SYNC_FAILED');
  }
}

/**
 * PCB 布局。
 *
 * 两种引擎：
 *  · `grid`（默认）—— 按元件焊盘包围盒排成网格，间距可控，**保证不重叠**
 *  · `auto` —— 官方 `autoLayout`
 *
 * 为什么默认不用官方 autoLayout：实测它**不做间距优化**，3 个器件也能让焊盘直接叠在一起
 * （U1 与 C2 中心距 47mil，而两者焊盘半宽和 39.5mil + 半高和 46.3mil → 真重叠，
 * DRC 报 0.006mm 间距违规）。布局的正确性比"官方算法"更重要。
 */
export async function edaPcbLayout(
  input: { timeoutMs?: number; engine?: 'grid' | 'auto' | 'cluster'; gap?: number; regulatorGroup?:boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const cli = cliPath();
    const budget = Math.min(input.timeoutMs ?? 300_000, 540_000);
    const engine = input.engine ?? 'grid';
    const gap = Math.max(20, input.gap ?? 60); // mil，默认 60mil ≈ 1.5mm

    // ---- cluster：按网络连接关系布局（计算在 Node 侧，执行在编辑器）----
    if (engine === 'cluster') {
      const read = await invoke<{
        ok: boolean;
        err?: string;
        comps: Array<{ id: string; des: string; x: number; y: number }>;
        pads: Array<{ cid: string; net: string }>;
      }>(st.sessionId, `
        const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
        const board = (boards || []).find(b => b.pcb && b.schematic);
        if (!board) return { ok: false, err: '没有可用的 Board/PCB', comps: [], pads: [] };
        await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
        if (!await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000)) return {ok:false,err:'PCB 未就绪'};
        ${TWO_LAYER_GUARD_JS}
        const cs = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
        const ps = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        return {
          ok: true,
          comps: cs.map(c => ({ id: String(c.primitiveId || ''), des: String(c.designator || ''), x: Number(c.x), y: Number(c.y) })),
          pads: ps.map(p => ({ cid: String(p.primitiveId || ''), net: String(p.net || '') })),
        };
      `, { cliPath: cli, timeoutMs: budget });

      if (!read.ok || !read.value?.ok) {
        return {
          ok: false,
          error: { code: 'PCB_LAYOUT_FAILED', message: read.value?.err ?? '读不到 PCB 器件/焊盘' },
        };
      }
      const comps = read.value.comps;
      const pads = read.value.pads;

      // 焊盘归属器件：primitiveId 前缀最长匹配（和 pad-fix 里一致）
      const ownerOf = (padId: string): string => {
        let best = '';
        let bestLen = 0;
        for (const c of comps) {
          if (c.id && padId.indexOf(c.id) === 0 && c.id.length > bestLen) {
            best = c.des;
            bestLen = c.id.length;
          }
        }
        return best;
      };

      // 每个器件的占位尺寸：焊盘包围盒
      const sizeOf = new Map<string, { w: number; h: number }>();
      const padSize = new Map<string, { w: number; h: number }>();
      {
        const w2 = await invoke<{ pads: Array<{ cid: string; w: number; h: number }> }>(st.sessionId, `
          const ps = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
          return { pads: ps.map(p => {
            const pd = p.pad;
            return { cid: String(p.primitiveId || ''),
              w: Array.isArray(pd) && pd.length >= 3 ? Number(pd[1]) || 0 : 0,
              h: Array.isArray(pd) && pd.length >= 3 ? Number(pd[2]) || 0 : 0 };
          }) };
        `, { cliPath: cli, timeoutMs: budget });
        for (const pp of w2.value?.pads ?? []) padSize.set(pp.cid, { w: pp.w, h: pp.h });
      }
      // 用焊盘中心算器件尺寸
      const bbox = new Map<string, { x0: number; y0: number; x1: number; y1: number }>();
      {
        const w3 = await invoke<{ pads: Array<{ cid: string; x: number; y: number }> }>(st.sessionId, `
          const ps = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
          return { pads: ps.map(p => ({ cid: String(p.primitiveId || ''), x: Number(p.x), y: Number(p.y) })) };
        `, { cliPath: cli, timeoutMs: budget });
        for (const pp of w3.value?.pads ?? []) {
          const des = ownerOf(pp.cid);
          if (!des) continue;
          const sz = padSize.get(pp.cid) ?? { w: 0, h: 0 };
          const b = bbox.get(des) ?? { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
          b.x0 = Math.min(b.x0, pp.x - sz.w / 2);
          b.x1 = Math.max(b.x1, pp.x + sz.w / 2);
          b.y0 = Math.min(b.y0, pp.y - sz.h / 2);
          b.y1 = Math.max(b.y1, pp.y + sz.h / 2);
          bbox.set(des, b);
        }
      }
      for (const [des, b] of bbox) {
        sizeOf.set(des, {
          w: Math.max(40, b.x1 - b.x0),
          h: Math.max(30, b.y1 - b.y0),
        });
      }

      // 网络表：按 net 归组焊盘所属器件
      const netMap = new Map<string, string[]>();
      for (const p of pads) {
        if (!p.net) continue;
        const des = ownerOf(p.cid);
        if (!des) continue;
        const arr = netMap.get(p.net) ?? [];
        arr.push(des + '.pin');
        netMap.set(p.net, arr);
      }
      const nets = [...netMap.entries()].map(([name, pins]) => ({ name, pins }));

      const { clusterLayout, sharedNetWeights } = await import('../kernel/layout/cluster.ts');
      const nodes = comps
        .filter((c) => sizeOf.has(c.des))
        .map((c) => ({ id: c.des, w: sizeOf.get(c.des)!.w, h: sizeOf.get(c.des)!.h }));
      if (nodes.length === 0) {
        return { ok: false, error: { code: 'PCB_LAYOUT_FAILED', message: 'PCB 上没有可布局的器件（都没焊盘？）' } };
      }
      const weights = sharedNetWeights(nets, (pin) => pin.split('.')[0] ?? '');
      const laid = input.regulatorGroup
        ? (await import('../kernel/layout/regulator.ts')).regulatorLayout(nodes,weights,gap)
        : clusterLayout(nodes,weights,gap);

      // 换算到画布坐标：左上角起点 (200, -200)，y 向下为负
      const ORIGIN_X = 200;
      const ORIGIN_Y = -200;
      const moves = nodes.map((nd) => {
        const rel = laid.pos.get(nd.id)!;
        // 器件锚点要减去「焊盘包围盒中心相对器件原点」的偏移
        const cur = comps.find((c) => c.des === nd.id)!;
        const b = bbox.get(nd.id)!;
        const offX = (b.x0 + b.x1) / 2 - cur.x;
        const offY = (b.y0 + b.y1) / 2 - cur.y;
        const targetCenterX = ORIGIN_X + rel.x + (input.regulatorGroup?0:nd.w / 2);
        const targetCenterY = ORIGIN_Y - rel.y - (input.regulatorGroup?0:nd.h / 2);
        return { des: nd.id, x: Math.round(targetCenterX - offX), y: Math.round(targetCenterY - offY) };
      });

      const apply = await invoke<{ ok: boolean; done: number; actual?:typeof moves; err?: string; clearedTraces?: number }>(st.sessionId, `
        ${TWO_LAYER_GUARD_JS}
        const moves = ${JSON.stringify(moves)};
        const cs = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
        const byDes = new Map(cs.map(c => [String(c.designator || ''), String(c.primitiveId || '')]));
        let done = 0;
        for (const m of moves) {
          const cid = byDes.get(m.des);
          if (!cid) continue;
          try { await eda.pcb_PrimitiveComponent.modify(cid, { x: m.x, y: m.y }); done++; } catch (e) {}
        }
        await new Promise(r => setTimeout(r, 600));

        // **挪了器件就必须清掉旧走线。**
        // 走线的两个端点固定在画布坐标上，器件一移动，走线就成了「挂在空气里的悬空段」，
        // 但 router 的几何里它们还在（当障碍、当已连通），于是：
        //   · 新布线和旧走线互相挡
        //   · 「已连通」判断失真，飞线数不降反增
        // 实测证据：某块板 route 剩 3 条 → 重排 layout → route 变成剩 7 条。
        // 所以只要真挪动了器件，就把旧走线和过孔一起清掉（板框/器件/焊盘都保留）。
        let clearedTraces = 0;
        if (done > 0) {
          try {
            const oldLines = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) || [];
            const ids = oldLines.filter(l => layerEvidence.activeCopper.includes(Number(l.layer))).map(l => l.primitiveId).filter(Boolean);
            if (ids.length > 0) { await eda.pcb_PrimitiveLine.delete(ids); clearedTraces += ids.length; }
          } catch (e) {}
          try {
            const oldVias = (await eda.pcb_PrimitiveVia.getAll().catch(() => [])) || [];
            const vids = oldVias.map(v => v.primitiveId).filter(Boolean);
            if (vids.length > 0) { await eda.pcb_PrimitiveVia.delete(vids); clearedTraces += vids.length; }
          } catch (e) {}
          await new Promise(r => setTimeout(r, 400));
        }
        const actual = ${!!input.regulatorGroup} ? (await eda.pcb_PrimitiveComponent.getAll()).map(c=>({
          des:String(c.designator),x:Number(c.x),y:Number(c.y)
        })) : undefined;
        return { ok: true, done, clearedTraces, actual };
      `, { cliPath: cli, timeoutMs: budget });
      if (!apply.ok || !apply.value?.ok) return {ok:false,error:{code:'PCB_LAYOUT_FAILED',message:apply.value?.err ?? '布局写入失败'}};

      const warnings: string[] = [];

      if(input.regulatorGroup && (!apply.value?.actual || apply.value.done!==moves.length ||
          moves.some((m:{des:string;x:number;y:number})=>!apply.value!.actual!.some((c:typeof m)=>c.des===m.des && Math.hypot(c.x-m.x,c.y-m.y)<=1))))
        return {ok:false,error:{code:'PCB_LAYOUT_FAILED',message:'稳压布局读回与目标不符'}};
      // **板框不够大就自动撑开。**
      // 实测踩过：Agent 自己拍板框尺寸（840x494）比布局需要的还小，
      // 于是陷入「layout → outline → route → 还是不通 → 再 outline」的循环，
      // 40 步都没走完。布局本来就知道自己需要多大地方，顺手把框撑好，省掉 2-3 步。
      const needW = Math.ceil((laid.bbox.w + 2 * gap + 200) / 50) * 50;
      const needH = Math.ceil((laid.bbox.h + 2 * gap + 200) / 50) * 50;
      let outlineFixed = false;
      {
        const cur = await invoke<{ ok: boolean; w: number; h: number }>(st.sessionId, `
          const polys = ((await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [])
            .filter(p => Number(p.layer) === 11);
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const p of polys) {
            let raw = p.polygon;
            if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { continue; } }
            const flat = (raw && raw.polygon) || raw;
            if (!Array.isArray(flat)) continue;
            const nums = [];
            for (const v of flat) { const n = Number(v); if (Number.isFinite(n)) nums.push(n); }
            for (let k = 0; k + 1 < nums.length; k += 2) {
              x0 = Math.min(x0, nums[k]); x1 = Math.max(x1, nums[k]);
              y0 = Math.min(y0, nums[k+1]); y1 = Math.max(y1, nums[k+1]);
            }
          }
          return { ok: Number.isFinite(x0), w: Number.isFinite(x0) ? x1 - x0 : 0, h: Number.isFinite(y0) ? y1 - y0 : 0 };
        `, { cliPath: cli, timeoutMs: budget });
        const haveW = cur.value?.w ?? 0;
        const haveH = cur.value?.h ?? 0;
        if (haveW + 1 < needW || haveH + 1 < needH) {
          const { rectPoints, toPolygonSource } = await import('./eda-outline.ts');
          const src = toPolygonSource(rectPoints(needW, needH, 0, 0));
          const made = await invoke<{ ok: boolean; err?: string }>(st.sessionId, `
            const oldOnes = ((await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [])
              .filter(x => Number(x.layer) === 11);
            const oldIds = oldOnes.map(x => x.primitiveId).filter(Boolean);
            if (oldIds.length > 0) { try { await eda.pcb_PrimitivePolyline.delete(oldIds); } catch (e) {} }
            const poly = await eda.pcb_MathPolygon.createPolygon(${JSON.stringify(src)});
            if (!poly) return { ok: false, err: 'createPolygon 失败' };
            const pl = await eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false);
            if (!pl) return { ok: false, err: 'PrimitivePolyline.create 失败' };
            await new Promise(r => setTimeout(r, 400));
            return { ok: true };
          `, { cliPath: cli, timeoutMs: budget });
          if (made.value?.ok) {
            outlineFixed = true;
            warnings.push(
              `板框原来是 ${Math.round(haveW)}x${Math.round(haveH)}mil，放不下布局，` +
                `**已自动撑到 ${needW}x${needH}mil**`,
            );
          } else {
            warnings.push(
              `板框只有 ${Math.round(haveW)}x${Math.round(haveH)}mil，布局需要 ${needW}x${needH}mil，` +
                `自动撑开失败（${made.value?.err ?? '未知'}）——请手动 eda_pcb_outline({width:${needW},height:${needH}})`,
            );
          }
        }
      }
      warnings.push('按「共享网络数」把器件拉近再分离重叠；不是最优解，但比按数量摆网格更贴布线需求');

      return {
        ok: true,
        data: {
          engine: 'cluster',
          components: nodes.length,
          movedCount: apply.value?.done ?? 0,
          /** 挪器件时一并清掉的旧走线/过孔数（器件一动原来的走线就失效了） */
          clearedTraces: apply.value?.clearedTraces ?? 0,
          placed: apply.value?.actual ?? moves,
          usedNets: nets.length,
          bbox: laid.bbox,
          iterations: laid.iterations,
          warnings,
          hint:
            '已按连接关系布局。接着 eda_pcb_route({layers:[1,2]}) 布线；' +
            '若仍布不通，先 eda_pcb_outline 把板框加大到上面建议的尺寸',
        },
      };
    }

    const layoutCode =
      engine === 'auto'
        ? `
      try { await eda.pcb_Document.autoLayout(); }
      catch (e) { return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 200) }; }
      await new Promise(r => setTimeout(r, 800));`
        : `
      // 网格布局：按焊盘包围盒算单元尺寸，行列都留 gap，天然不重叠
      const compsForGrid = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
      const padsForGrid = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
      const boxes = [];
      for (let i = 0; i < compsForGrid.length; i++) {
        const c = compsForGrid[i];
        const cid = String(c.primitiveId || '');
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0;
        for (let j = 0; j < padsForGrid.length; j++) {
          const p = padsForGrid[j];
          if (String(p.primitiveId || '').indexOf(cid) !== 0) continue;
          const pad = p.pad;
          const w = Array.isArray(pad) && pad.length >= 3 ? Number(pad[1]) || 0 : 0;
          const h = Array.isArray(pad) && pad.length >= 3 ? Number(pad[2]) || 0 : 0;
          const px = Number(p.x), py = Number(p.y);
          minX = Math.min(minX, px - w / 2); maxX = Math.max(maxX, px + w / 2);
          minY = Math.min(minY, py - h / 2); maxY = Math.max(maxY, py + h / 2);
          n++;
        }
        if (n === 0) continue;
        boxes.push({
          cid, cx: Number(c.x), cy: Number(c.y),
          w: maxX - minX, h: maxY - minY,
          offX: (minX + maxX) / 2 - Number(c.x),
          offY: (minY + maxY) / 2 - Number(c.y),
        });
      }
      if (boxes.length > 0) {
        const GAP = ${gap};
        const maxW = Math.max.apply(null, boxes.map(b => b.w));
        const maxH = Math.max.apply(null, boxes.map(b => b.h));
        const cols = Math.max(1, Math.round(Math.sqrt(boxes.length)));
        const originX = 200, originY = -200;
        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i];
          const col = i % cols;
          const row = Math.floor(i / cols);
          // 单元中心 = 原点 + 列/行 × (单元尺寸 + 间距)
          const cellCx = originX + col * (maxW + GAP) + maxW / 2;
          const cellCy = originY - row * (maxH + GAP) - maxH / 2;
          // 元件锚点 = 单元中心 − 焊盘组相对元件的偏移
          const nx = cellCx - b.offX;
          const ny = cellCy - b.offY;
          try { await eda.pcb_PrimitiveComponent.modify(b.cid, { x: nx, y: ny }); } catch (e) {}
        }
        await new Promise(r => setTimeout(r, 600));

        // **排完检查有没有跑出板框。**
        // 踩过的坑：Type-C 座子很宽，按 sqrt(数量) 定列数会让整排超出 800mil 板宽，
        // 结果 10 个焊盘判「超出板框」，布线时连理论空间都没有。
        // 这里把越界情况明确报出来，并给出该用多大的板框。
        let layoutWarn = '';
        // **板框 polyline 的 polygon 是个字符串**，形如：
        //   "{\"polygon\":[0,0,\"L\",800,0,800,-1200,0,-1200,0,0]}"
        // 扁平坐标数组，**中间夹着 "L" 这类命令符**。
        //
        // 踩过的坑：直接按 flat[k], flat[k+1] 两两配对会**全部错位**——
        // k=2 时拿到的是 "L" 和它后面的数字，Number("L") 是 NaN 被跳过，
        // 于是后面每对都偏了一位。实测一块 0~1800 × -1400~0 的板框
        // 被读成 -1400~0 × 0~1800（旋转 90°），越界判定全错、排查很久。
        //
        // 正确做法：先把所有数字挑出来，再两两配对。
        try {
          const polys = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
          const outline = polys.filter(p => Number(p.layer) === 11);
          if (outline.length > 0) {
            let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
            for (const p of outline) {
              let raw = p.polygon;
              if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { continue; } }
              const flat = (raw && raw.polygon) || raw;
              if (!Array.isArray(flat)) continue;
              // 挑数字：命令符（"L"/"C"/"A" 等）会占位，必须滤掉
              // 注意 numns 这类带 TS 类型标注的写法不能出现在这里——
              // 这段是拼进 invoke 的纯 JS 字符串，编辑器会报 Missing initializer
              const nums = [];
              for (const v of flat) {
                const n = typeof v === 'number' ? v : Number(v);
                if (Number.isFinite(n)) nums.push(n);
              }
              for (let k = 0; k + 1 < nums.length; k += 2) {
                // 注意：这段代码是**拼进 invoke 的纯 JS 字符串**，不能带 TS 语法。
                // 之前写了 nums[k]! 非空断言，编辑器直接报
                // "Missing initializer in const declaration"，整个布局脚本语法错。
                const px = nums[k];
                const py = nums[k + 1];
                bx0 = Math.min(bx0, px); bx1 = Math.max(bx1, px);
                by0 = Math.min(by0, py); by1 = Math.max(by1, py);
              }
            }
            if (Number.isFinite(bx0) && bx1 > bx0) {
              let outCount = 0, maxX = -Infinity, minY = Infinity;
              const padsNow = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
              for (const p of padsNow) {
                const pd = p.pad;
                const w = Array.isArray(pd) && pd.length >= 3 ? Number(pd[1]) || 0 : 0;
                const h = Array.isArray(pd) && pd.length >= 3 ? Number(pd[2]) || 0 : 0;
                const px = Number(p.x), py = Number(p.y);
                maxX = Math.max(maxX, px + w / 2); minY = Math.min(minY, py - h / 2);
                if (px - w / 2 < bx0 || px + w / 2 > bx1 || py - h / 2 < by0 || py + h / 2 > by1) outCount++;
              }
              if (outCount > 0) {
                const needW = Math.ceil(Math.max(bx1 - bx0, maxX - bx0) / 50) * 50;
                const needH = Math.ceil(Math.max(by1 - by0, by1 - minY) / 50) * 50;
                layoutWarn = '有 ' + outCount + ' 个焊盘跑出板框（板框 ' +
                  Math.round(bx1 - bx0) + 'x' + Math.round(by1 - by0) + 'mil）。' +
                  '原因是器件太宽（如 Type-C 座子）、列数按 sqrt(数量) 定的排不下。' +
                  '**先 eda_pcb_outline({width:' + needW + ',height:' + needH + '}) 加大板框，' +
                  '再用更大的 gap 重排**';
              }
            }
          }
        } catch (e) {}
        if (layoutWarn) return { ok: false, err: layoutWarn };
      }`;

    const r = await invoke<{ ok: boolean; err?: string; before?: unknown[]; after?: unknown[]; arranged?: number }>(
      st.sessionId,
      `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic);
      if (!board) return { ok: false, err: '没有可用的 Board/PCB' };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪' };
      ${TWO_LAYER_GUARD_JS}

      const snap = async () => ((await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [])
        .map(c => ({ d: c.designator, x: Math.round(c.x), y: Math.round(c.y) }));
      const before = await snap();
      ${layoutCode}
      const compsNow = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
      const after = compsNow.map(c => ({ d: c.designator, x: Math.round(c.x), y: Math.round(c.y) }));
      return { ok: true, before, after, arranged: compsNow.length };
    `,
      { cliPath: cli, timeoutMs: budget },
    );

    const v = r.value;
    if (!r.ok || !v?.ok) {
      // **别把底层原因吞掉。**
      // 原来这里只写 v?.err ?? '布局失败'，当 invoke 本身失败时
      // （v 是 undefined）就只剩一句「布局失败」，什么线索都没有。
      const detail =
        v?.err ??
        (r.error ? `${r.error.code ?? 'CLI'}：${String(r.error.message ?? '')}` : '布局失败（无详情）');
      return { ok: false, error: { code: 'PCB_LAYOUT_FAILED', message: detail } };
    }

    const before = (v.before ?? []) as Array<{ d: string; x: number; y: number }>;
    const after = (v.after ?? []) as Array<{ d: string; x: number; y: number }>;
    const moved = after.filter((a) => {
      const b = before.find((x) => x.d === a.d);
      return b && (Math.abs(b.x - a.x) > 1 || Math.abs(b.y - a.y) > 1);
    });

    const warnings: string[] = [];
    if (after.length <= 1) warnings.push('PCB 上元件太少（≤1），布局没有可优化的空间');
    if (moved.length === 0 && after.length > 1) warnings.push('元件位置没有变化');
    if (engine === 'grid') warnings.push(`使用网格布局（gap=${gap}mil）；官方 autoLayout 不做间距优化，容易焊盘重叠`);

    return {
      ok: true,
      data: {
        engine,
        components: after.length,
        movedCount: moved.length,
        before,
        after,
        warnings,
      },
    };
  } catch (err) {
    return toolFailure(err, 'PCB_LAYOUT_FAILED');
  }
}

/** PCB 状态：元件、焊盘、板框、飞线 */
export async function edaPcbStatus(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const cli = cliPath();

    const r = await invoke<Record<string, unknown>>(st.sessionId, `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic);
      if (!board) return { err: '没有可用的 Board/PCB' };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);

      const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
      let pads = 0;
      try { pads = ((await eda.pcb_PrimitivePad.getAll()) || []).length; } catch (e) {}
      let outline = 0;
      try {
        const pl = (await eda.pcb_PrimitivePolyline.getAll()) || [];
        outline = pl.filter(x => Number(x.layer) === 11).length;
      } catch (e) {}
      let ratlines = null;
      try {
        const result = await eda.pcb_Document.getRatlines();
        if (Array.isArray(result && result.items)) ratlines = result.items.length;
      } catch (e) {}

      return {
        pcbName: board.pcb.name, ready,
        components: comps.length,
        designators: comps.map(c => c.designator || '').filter(Boolean),
        pads, outlineCount: outline, ratlines,
      };
    `, { cliPath: cli, timeoutMs: 120_000 });

    if (!r.ok) {
      return { ok: false, error: { code: 'PCB_STATUS_FAILED', message: JSON.stringify(r.error).slice(0, 300) } };
    }
    const v = r.value ?? {};
    const warnings: string[] = [];
    if (Number(v.outlineCount ?? 0) === 0) warnings.push('没有板框');
    if (Number(v.components ?? 0) === 0) warnings.push('PCB 上没有元件');
    if (v.ratlines === null || !Number.isSafeInteger(v.ratlines) || Number(v.ratlines) < 0) {
      warnings.push('飞线数量未核实');
    }

    return { ok: true, data: { ...v, warnings } };
  } catch (err) {
    return toolFailure(err, 'PCB_STATUS_FAILED');
  }
}
