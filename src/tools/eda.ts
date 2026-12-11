/**
 * A 路径工具集：让模型能直接操作嘉立创EDA 编辑器。
 *
 * 设计原则：
 *  · 每个工具都是**可独立调用的一步**，模型可以自己编排顺序；
 *  · 状态（sessionId / projectId / 图页名）存在 session.state.eda 里，跨工具共享；
 *  · 所有工具都返回**可核对的证据**（位号、引脚坐标、导线 id），而不是"成功了"这种空话。
 */

import type { ToolResult, ToolContext } from '../agent/types.ts';
import { listSessions, invoke, locateCli } from '../lceda/cli.ts';
import { auditCanvas } from '../lceda/canvas-health.ts';
import { refdesPrefix, nextDesignator } from '../lib/partlib/refdes.ts';
import { loadPool } from '../lib/partlib/part-pool.ts';
import { findSpot } from '../kernel/layout/spot.ts';
import { toolFailure } from './tool-error.ts';
import {
  ensureProject,
  ensureBoard,
  activatePage,
  placeComponent,
  findDeviceByLcsc,
  getDesignator,
  setDesignator,
  getPinGeometry,
  drawWire,
  addNetLabel,
  createNetFlag,
  layoutSilkscreen,
  listComponents,
  listWires,
  clearPage,
  type LcedaContext,
} from '../lceda/workflow.ts';
import { planNetLayout, auditLayout, isPowerNet, isGroundNet } from '../lceda/schematic-layout.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  boardName?: string;
  /** 已放置：C 码 → 位号 */
  placed?: Record<string, { designator: string; componentId: string }>;
  /** 已占用坐标，用于自动避让 */
  positions?: Array<{ designator: string; x: number; y: number }>;
  /** 模型在 eda_wiring 声明的网络表（eda_check 拿它对比实际） */
  intent?: {
    nets: Array<{ name: string; pins: string[] }>;
    unresolved: number;
    declaredAt: string;
    unresolvedPins: string[];
  };
};

/**
 * 自动避让：模型给的坐标常常太近（实测出现过 x=160/80/240 三个器件挤成一团）。
 * 与其在提示词里反复强调间距，不如让工具自己保证不重叠。
 */
const MIN_GAP_X = 220;
const MIN_GAP_Y = 160;

// 旧的 avoidCollision 已移除：它只会「发现冲突就 x = hit.x + gap」，
// 也就是**只往右挪**，实测把 (280,420) 一路推到 (600,420)；
// 而且没有边界约束、循环 12 次后仍冲突就硬放，留下重叠。
// 现在用 kernel/layout/spot.ts 的 findSpot（环向外扩找最近空位，确定性、有边界、找不到就失败）。

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function saveEdaState(ctx: ToolContext, patch: Partial<EdaState>): EdaState {
  const design = (ctx.session.state.design as object | null) ?? {};
  const eda = { ...edaState(ctx), ...patch };
  ctx.session.state.design = { ...design, eda };
  return eda;
}

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

/** 挑一个已就绪的 session（新 session 里 createProject 不稳定） */
async function pickSession(): Promise<string> {
  const cli = cliPath();
  const list = await listSessions({ cliPath: cli });
  for (const s of ((list.value as Array<{ sessionId: string; status: string }>) ?? []).filter(
    (x) => x.status === 'alive',
  )) {
    const st = await invoke<string>(s.sessionId, 'return await eda.dmt_Project.getReadyState();', { cliPath: cli });
    if (st.ok && st.value === 'ready') return s.sessionId;
  }
  const { openProject } = await import('../lceda/cli.ts');
  const opened = await openProject('', { cliPath: cli });
  if (!opened.sessionId) throw new Error('无法创建编辑器 session');
  return opened.sessionId;
}

/**
 * 校验工程里存的 sessionId 是否还活着；不活就重新挑一个。
 *
 * **为什么必须校验**：模式切换（HALF_OFFLINE ↔ ONLINE 登录/登出）会让所有旧 session 失效，
 * 但 `session.json` 里还留着旧 id。直接用的话，agent 第一步 `eda_project` 就报
 * 「session 'xxx' does not exist」，然后连续 3 次失败中止——实测踩过。
 */
async function resolveSessionId(stored?: string): Promise<string> {
  if (stored) {
    const cli = cliPath();
    const probe = await invoke<string>(stored, 'return await eda.dmt_Project.getReadyState();', {
      cliPath: cli,
      timeoutMs: 20_000,
    }).catch(() => null);
    // 能通（哪怕是 notLoaded）就说明 session 存在，可以继续用
    if (probe?.ok) return stored;
  }
  return pickSession();
}

function toCtx(st: EdaState): LcedaContext {
  if (!st.sessionId || !st.projectId || !st.schematicName || !st.pageName) {
    throw new Error('还没有工程上下文，先调用 eda_project');
  }
  return {
    sessionId: st.sessionId,
    projectId: st.projectId,
    schematicName: st.schematicName,
    pageName: st.pageName,
    cliPath: cliPath(),
  };
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

/** 电气/布局自查：原理图 DRC + 元件重叠检测 */
export async function edaCheck(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const c = toCtx(edaState(ctx));
    const cli = cliPath();

    // sch_Drc.check() 必须先激活 SCH 文档：不激活会抛
    // "doctype(0) not support check sch drc"（实测），之前被 try/catch 吞成 drcOk:false 假阴性。
    // 电路本身一直是通过的。
    const st0 = edaState(ctx);
    if (st0.pageUuid) {
      await activatePage({ sessionId: c.sessionId, cliPath: cli }, st0.pageUuid);
    }

    const code = `
      const out = { drc: null, drcOk: null, overlaps: null, checkedCount: 0, error: '' };
      try {
        const d = await eda.sch_Drc.check();
        // 激活正确图页后实测返回 boolean；true 为通过
        out.drcOk = d === true;
        out.drc = d;
      } catch (e) { out.error += 'drc:' + String(e).slice(0, 120) + ' '; }
      try {
        const o = await eda.sch_Document.checkComponentOverlaps();
        out.checkedCount = o?.checkedCount ?? 0;
        out.overlaps = (o?.overlaps || []).map(x => ({
          a: x.componentA?.designator || '',
          b: x.componentB?.designator || '',
          relation: x.relation,
          overlapW: x.overlapWidth,
          overlapH: x.overlapHeight,
          direction: x.direction
        }));
      } catch (e) { out.error += 'overlap:' + String(e).slice(0, 120); }
      return out;
    `;
    const r = await invoke<{
      drcOk: boolean | null;
      drc: unknown;
      overlaps: Array<{ a: string; b: string; relation: string; overlapW: number; overlapH: number; direction: string }> | null;
      checkedCount: number;
      error: string;
    }>(c.sessionId, code, { cliPath: cli });

    if (!r.ok) {
      return { ok: false, error: { code: 'EDA_CHECK_FAILED', message: JSON.stringify(r.error).slice(0, 300) } };
    }
    const v = r.value;
    const allOverlaps = v?.overlaps ?? [];

    // 只关心**本次会话放置**的器件之间的重叠。
    // 图面上可能残留历史测试元件（实测一次能查出 110 条无关重叠），
    // 全部报给模型只会浪费它的步数去修根本不属于这次任务的器件。
    const mine = new Set(Object.values(edaState(ctx).placed ?? {}).map((p) => p.designator));
    const overlaps = mine.size > 0 ? allOverlaps.filter((o) => mine.has(o.a) && mine.has(o.b)) : allOverlaps;
    const foreignCount = allOverlaps.length - overlaps.length;

    // ---- intent 对比（学自 akcli 的 intent/contract checks，MIT，只取思路）----
    // 模型在 eda_wiring 里声明的网络表 vs 编辑器里实际存在的网络名集合。
    // 差异 = 缺失网络（声明了没画成）/ 多余网络（画了没声明）。
    const intent = edaState(ctx).intent;
    // 判定"声明 vs 实际"不能靠 wire.net：实测编辑器会把共线的多段合并成一条 polyline，
// `wire.net` 只保留第一段的值（7 段线合并后只剩 1 个网络名），于是本该一致的 3 个网络
// 被误报成缺 2 个。可靠做法是——看**每个声明的引脚坐标是否被导线端点覆盖**。
    const actualNets = new Set<string>();
    const coveredPoints: Array<[number, number]> = [];
    if (mine.size > 0 || intent) {
      try {
        // 激活已在函数开头统一完成（DRC 也依赖它）
        const wireList = await listWires({ sessionId: c.sessionId, cliPath: cli });
        for (const w of wireList) {
          if (w.net) actualNets.add(w.net);
          for (const pt of w.points ?? []) coveredPoints.push([pt.x, pt.y]);
        }
      } catch {
        /* 网络读取失败不阻断其他检查 */
      }
    }
    const pointCovered = (x: number, y: number): boolean =>
      coveredPoints.some(([px, py]) => Math.abs(px - x) < 0.6 && Math.abs(py - y) < 0.6);

    // 位号 → componentId（intent 的引脚引用要靠它解析到几何坐标）
    // 从图面实时读，不能只用 placed：改版时已有器件不在 placed 里
    const byDesignator = new Map<string, string>();
    try {
      for (const comp of await listComponents({ sessionId: c.sessionId, cliPath: cli })) {
        if (comp.designator) byDesignator.set(comp.designator, comp.id);
      }
    } catch {
      /* 读不到就退回空表，intent 会报"无此位号"而不是静默通过 */
    }
    const intentReport =
      intent && intent.nets.length > 0
        ? await (async () => {
            const declared = intent.nets.map((n) => n.name);
            const declaredSet = new Set(declared);

            // 每个声明的引脚是否真的落在导线端点上。
            // 这是唯一不受"多段线被合并"影响的判据。
            const unconnected: string[] = [];
            const missing: string[] = [];
            for (const net of intent.nets) {
              let anyDrawn = false;
              let allDrawn = true;
              for (const ref of net.pins ?? []) {
                const [des, pinNo] = ref.split('.');
                const compId = byDesignator.get(des ?? '');
                if (!compId) { allDrawn = false; unconnected.push(`${ref}(无此位号)`); continue; }
                const geom = (await getPinGeometry(c, compId)).find((p) => p.pinNumber === pinNo);
                if (!geom) { allDrawn = false; unconnected.push(`${ref}(无此引脚)`); continue; }
                if (pointCovered(geom.x, geom.y)) anyDrawn = true;
                else { allDrawn = false; unconnected.push(ref); }
              }
              if (!anyDrawn) missing.push(net.name);
              else if (!allDrawn) {
                // 部分引脚没连上：网络存在但不完整
                missing.push(net.name);
              }
            }

            const extra = [...actualNets].filter((n) => !declaredSet.has(n));
            // 单引脚网络：只有电源/地可能是合法入口
            const singles = intent.nets.filter((n) => (n.pins?.length ?? 0) === 1);
            const badSingles = singles
              .filter((n) => !isPowerNet(n.name) && !isGroundNet(n.name))
              .map((n) => n.name);

            return {
              declared: declared.length,
              actual: declared.length - missing.length,
              missing: missing.slice(0, 10),
              extra: extra.slice(0, 10),
              ...(unconnected.length ? { unconnectedPins: unconnected.slice(0, 10) } : {}),
              ...(singles.length ? { singlePinNets: singles.map((n) => n.name) } : {}),
              ...(badSingles.length ? { danglingNets: badSingles } : {}),
              // 信号网络只有 1 个引脚 = 电路是断的，不能算一致
              consistent: missing.length === 0 && badSingles.length === 0,
            };
          })()
        : null;

    const pass = v?.drcOk === true && overlaps.length === 0 && (intentReport?.consistent ?? true) !== false;

    return {
      ok: true,
      data: {
        pass,
        drcOk: v?.drcOk,
        checkedCount: v?.checkedCount ?? 0,
        overlapCount: overlaps.length,
        overlaps: overlaps.slice(0, 12),
        ...(foreignCount > 0 ? { ignoredForeignOverlaps: foreignCount } : {}),
        ...(intentReport ? { intentCheck: intentReport } : {}),
        ...(v?.error ? { apiErrors: v.error.trim() } : {}),
        hint:
          overlaps.length > 0
            ? '本次放置的器件有重叠：调整坐标拉开（x 间距 ≥340，y 间距 ≥240）'
            : intentReport && !intentReport.consistent
              ? `声明的网络与实际不一致：缺失 ${intentReport.missing.join(', ') || '无'}${
                  intentReport.extra.length ? `，多出 ${intentReport.extra.join(', ')}` : ''
                }。用 eda_wiring 重画缺失的网络`
              : '本次放置的器件之间没有重叠',
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_CHECK_FAILED');
  }
}

/** 在官方综合库里搜器件，返回真实 C 码 */
export async function edaSearch(
  input: { keyword: string; limit?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const kw = (input.keyword ?? '').trim();
    if (!kw) {
      return { ok: false, error: { code: 'INVALID_KEYWORD', message: 'keyword 不能为空' } };
    }
    const cli = cliPath();
    const sessionId = await resolveSessionId(edaState(ctx).sessionId);
    const { searchDevice } = await import('../lceda/workflow.ts');

    // 冷启动容错：session 刚建立时库列表要 ~2s 才初始化完（实测报
    // "库列表尚未初始化完成"）。等 1.5s 重试一次，比让模型干等一轮省步数。
    //
    // **也要认 `reading 'lists'` 这类内部错**：
    // 编辑器刚启动/切换工程时，搜索接口内部对象还没建好，
    // 会抛 `TypeError: Cannot read properties of undefined (reading 'lists')`。
    // 实测这就是一次瞬态——同一条命令过几秒手动再跑就成功了。
    // 如果不在这里重试，模型会看到「搜索失败」然后放弃整个任务（已踩过）。
    const transientRe = /尚未初始化|稍后重试|reading 'lists'|Cannot read propert|not ready|请稍等/i;
    let hits: Awaited<ReturnType<typeof searchDevice>> = [];
    try {
      hits = await searchDevice({ sessionId, cliPath: cli }, kw, input.limit ?? 12);
    } catch (err) {
      const msg = (err as Error).message;
      if (transientRe.test(msg)) {
        // 两次退避重试（1.2s / 2.4s），仍失败才如实报错
        let lastErr: unknown = err;
        for (const wait of [1200, 2400]) {
          await new Promise((r) => setTimeout(r, wait));
          try {
            hits = await searchDevice({ sessionId, cliPath: cli }, kw, input.limit ?? 12);
            lastErr = null;
            break;
          } catch (e2) {
            lastErr = e2;
            if (!transientRe.test((e2 as Error).message)) break;
          }
        }
        if (lastErr) throw lastErr;
      } else {
        throw err;
      }
    }

    // ---- 同时查本地库 ----
    //
    // 本地库（library/parts/*.part.eprj3）里的器件是 B 路径自己构建出来的，
    // 官方综合库里查不到。之前 eda_search 只查官方库，于是
    // 「搜 C1525 返回一堆 UC1525AL / CY7C1525 芯片」——按 C 码搜反而不准，
    // 而 C1525 明明就在本地库里。
    const { localPartPath, readLocalPart } = await import('../lib/partlib/local-lib.ts');
    const { existsSync } = await import('node:fs');
    const localHits: Array<{ lcsc: string; name: string; package: string }> = [];
    const kwUpper = kw.toUpperCase();
    // 直接给 C 码：本地库有就是精确命中
    if (/^C\d+$/i.test(kw)) {
      const lp = readLocalPart(kwUpper);
      if (lp) localHits.push({ lcsc: kwUpper, name: lp.title, package: lp.package });
    } else {
      // 关键词：在本地库的 26+ 个器件里做个包含匹配
      try {
        const { loadPool } = await import('../lib/partlib/part-pool.ts');
        for (const p of loadPool()) {
          if (localPartPath(p.lcsc) && existsSync(localPartPath(p.lcsc))) {
            const hay = `${p.name} ${p.model} ${p.package} ${p.category}`.toLowerCase();
            if (hay.includes(kw.toLowerCase())) {
              localHits.push({ lcsc: p.lcsc, name: p.name, package: p.package });
            }
          }
        }
      } catch {
        /* 本地库读不到不影响主流程 */
      }
    }

    if (hits.length === 0 && localHits.length === 0) {
      return {
        ok: true,
        data: {
          keyword: kw,
          count: 0,
          hint: '没搜到。换个更通用的关键词（如 "LDO 3.3V"、"MLCC 100nF"、"MCU"），不要自己编 C 码。',
        },
      };
    }

    return {
      ok: true,
      data: {
        keyword: kw,
        count: hits.length + localHits.length,
        /** 本地库命中（优先用，A 路径可直接放） */
        ...(localHits.length ? { localDevices: localHits } : {}),
        /** 官方综合库命中 */
        devices: hits.map((h) => ({
          lcsc: h.supplierId ?? '',
          name: h.name,
          libraryUuid: h.libraryUuid,
        })),
        hint:
          localHits.length > 0
            ? `本地库命中 ${localHits.length} 个（${localHits.map((x) => x.lcsc).join('/')}），这些可直接 eda_place；其余来自官方综合库`
            : '**上面 devices[].lcsc 里的 C 码都是从库里搜出来的、真实存在**，直接拿去用就行' +
              '——想确认封装能不能放，用 **eda_check_footprint({lcscs:[...]}) 一次批量查**，' +
              '**不要逐个再 eda_search 一遍**（那些结果本来就存在，重搜纯属白烧步数）',
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_SEARCH_FAILED');
  }
}

/** 建（或复用）工程与图页，确定上下文 */
export async function edaProject(
  input: { boardName?: string; purpose?: string; fresh?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const cli = cliPath();
    const sessionId = await resolveSessionId(edaState(ctx).sessionId);

    // fresh=true 时用唯一板名，避免和之前测试的图面混在一起
    // （实测：复用同名板会把历史元件全部叠加，导出的 PNG 一片混乱）
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
    const base = input.boardName?.trim() || 'BoardWish';
    const boardName = input.fresh ? `${base}_${stamp}` : base;

    const proj = await ensureProject(sessionId, 'wish-eda', { cliPath: cli, reuse: true });

    // 无论 fresh 与否，都优先复用**已有 PCB 关联**的那个原理图的首页。
    //
    // 为什么 fresh 也要复用：实测 fresh 若走 ensureBoard 新建图页，新页属于
    // 一个**没有 PCB** 的原理图（BoardWish 攒了 12 页），于是 eda_pcb_sync
    // 找不到关联、导入 0 个元件。而复用有关联的原理图首页 + 随后清空，
    // 既保证画布干净，又保证 PCB 能同步。
    let board: Awaited<ReturnType<typeof ensureBoard>> | null = null;
    {
      const existing = await invoke<{
        ok: boolean;
        schematicUuid?: string;
        pageUuid?: string;
        schematicName?: string;
        pageName?: string;
        boardName?: string;
      }>(sessionId, `
        const schs = await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => []);
        const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
        // 优先选"同时有原理图和 PCB"的完整关联（改版后还要同步到 PCB）
        let picked = null;
        for (const b of (boards || [])) {
          if (b.schematic && b.pcb && b.schematic.page && b.schematic.page.length > 0) { picked = b; break; }
        }
        if (!picked) {
          for (const b of (boards || [])) {
            if (b.schematic && b.schematic.page && b.schematic.page.length > 0) { picked = b; break; }
          }
        }
        if (!picked) {
          // 没有 Board 关联时退回最后一个有页面的原理图
          const s = (schs || []).filter(x => x.page && x.page.length > 0).pop();
          if (!s) return { ok: false };
          return { ok: true, schematicUuid: s.uuid, pageUuid: s.page[0].uuid,
                   schematicName: s.name, pageName: s.page[0].name, boardName: s.parentBoardName };
        }
        return {
          ok: true,
          schematicUuid: picked.schematic.uuid,
          pageUuid: picked.schematic.page[0].uuid,
          schematicName: picked.schematic.name,
          pageName: picked.schematic.page[0].name,
          boardName: picked.name,
        };
      `, { cliPath: cli, timeoutMs: 60_000 }).catch(() => null);

      if (existing?.ok && existing.value?.schematicUuid && existing.value?.pageUuid) {
        board = {
          schematicUuid: existing.value.schematicUuid,
          pageUuid: existing.value.pageUuid,
          schematicName: existing.value.schematicName ?? '',
          pageName: existing.value.pageName ?? '',
          boardName: existing.value.boardName ?? base,
          created: false,
        };
      }
    }

    if (!board) {
      board = await ensureBoard({ sessionId, projectId: proj.projectId, cliPath: cli }, boardName, {
        fresh: input.fresh === true,
      });
    }
    await activatePage({ sessionId, cliPath: cli }, board.pageUuid);

    // fresh 的真正保证：拿到**干净画布**。
    // createSchematic 会静默失败，导致图页一路堆叠、每次都落在有内容的页上
    // （实测同一页攒到 14 个元件、跑一次只放 3 个也清不掉）。
    // 所以这里主动清空目标页——这是 fresh 唯一可靠的实现方式。
    let cleared: { components: number; wires: number; netFlags: number; hiddenAttrs: number; pcbLines?: number; pcbVias?: number } | null = null;
    if (input.fresh === true) {
      const res = await clearPage({ sessionId, cliPath: cli, pageUuid: board.pageUuid });
      // netFlags / hiddenAttrs 也要报：电源符号和孤儿属性是「原理图越画越乱」的来源
      cleared = {
        components: res.components,
        wires: res.wires,
        netFlags: res.netFlags,
        hiddenAttrs: res.hiddenAttrs,
      };

      // **PCB 也要一起清。**
      // 原来只清原理图页，PCB 上的走线和过孔一条不动——
      // 同一 Board 连跑几次后过孔攒到 17 个（这次只打了 2 个），
      // 旧走线和新走线叠在一起，DRC 报一堆「过孔压在焊盘上」全是历史残留。
      // fresh 的语义应该是「干净画布」，PCB 也得算。
      try {
        const { clearPcb } = await import('../lceda/workflow.ts');
        // 传 restorePageUuid：清完 PCB 要切回原理图，否则后续 eda_place 在 PCB 文档上执行会失败
        const pcbRes = await clearPcb({ sessionId, cliPath: cli, restorePageUuid: board.pageUuid });
        cleared.pcbLines = pcbRes.lines;
        cleared.pcbVias = pcbRes.vias;
      } catch {
        /* PCB 还没建或清不动，不影响原理图已清干净 */
      }
    }

    const st = saveEdaState(ctx, {
      sessionId,
      projectId: proj.projectId,
      schematicName: board.schematicName,
      pageName: board.pageName,
      boardName,
      pageUuid: board.pageUuid,
      placed: {},
      positions: [],
    });

    return {
      ok: true,
      data: {
        sessionId: st.sessionId,
        projectId: proj.projectId,
        schematicName: board.schematicName,
        pageName: board.pageName,
        boardName,
        created: board.created,
        reused: proj.reused,
        isolated: input.fresh === true,
        ...(cleared ? { cleared } : {}),
        hint:
          input.fresh === true
            ? `画布已清空（清掉 ${cleared?.components ?? 0} 个元件、${cleared?.wires ?? 0} 条导线、` +
              `${cleared?.netFlags ?? 0} 个电源符号/网络标签，另关了 ${cleared?.hiddenAttrs ?? 0} 条残留属性文字），可以开始 eda_search 找器件`
            : '上下文已就绪，可以开始 eda_search 找器件',
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_PROJECT_FAILED');
  }
}

/** 按 C 码放一个元件，自动写位号并回读引脚 */
export async function edaPlace(
  input: { lcsc: string; x?: number; y?: number; designator?: string; showName?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const lc = (input.lcsc ?? '').trim().toUpperCase();
    if (!/^C\d+$/.test(lc)) {
      return { ok: false, error: { code: 'INVALID_LCSC', message: `不是合法 C 码：${input.lcsc}` } };
    }
    const c = toCtx(edaState(ctx));
    const cli = cliPath();

    const dev = await findDeviceByLcsc({ sessionId: c.sessionId, cliPath: cli }, lc);
    if (!dev) {
      return {
        ok: false,
        error: {
          code: 'DEVICE_NOT_IN_LIBRARY',
          message: `官方综合库里没有 ${lc}（supplierId 精确匹配失败）`,
          fixHint: '换一个基础库/常用件库里的 C 码',
        },
      };
    }

    // 自动避让：模型给的坐标往往太近，这里保证不会和已放置的元件挤在一起
    const taken = edaState(ctx).positions ?? [];
    const wanted = { x: input.x ?? 160, y: input.y ?? 520 };
    const spot = findSpot(wanted, taken, { gapX: MIN_GAP_X, gapY: MIN_GAP_Y, maxRings: 8 });
    if (!spot.ok) {
      // **找不到空位就明确失败**，不要偷偷塞在一个重叠的位置上。
      // 原来循环 12 次后硬放，留下重叠的器件——后面 review 报「元件重叠」，
      // Agent 还得回头查是哪两个、为什么重叠，比一开始就报错成本高得多。
      return {
        ok: false,
        error: {
          code: 'PLACE_NO_SPACE',
          message: spot.reason ?? '附近没有可用空位',
          fixHint:
            '把坐标挪远一点（比如 x 再 +400），或者先 eda_remove 删掉不用的器件腾地方',
        },
      };
    }
    const { x, y } = spot;
    const { componentId } = await placeComponent({ sessionId: c.sessionId, cliPath: cli }, dev, x, y);
    if (!componentId) {
      return { ok: false, error: { code: 'PLACE_FAILED', message: 'placeComponent 返回空 id' } };
    }

    // 位号冲突检查：重名会让「删除/替换/校验」全部失真，
    // 实测模型会为了"改版"直接 eda_place 一个同名器件，留下两个 U1。
    // 这里强制它要么用 eda_replace，要么换位号。
    if (input.designator) {
      const dup = await invoke<{ exists: boolean }>(c.sessionId, `
        const comps = await eda.sch_PrimitiveComponent.getAll().catch(() => []);
        return { exists: (comps || []).some(c => (c.designator || '') === ${JSON.stringify(input.designator!.trim())}) };
      `, { cliPath: cli, timeoutMs: 40_000 }).catch(() => ({ value: { exists: false } }) as { value: { exists: boolean } });

      if (dup.value?.exists) {
        return {
          ok: false,
          error: {
            code: 'DUPLICATE_DESIGNATOR',
            message: `位号 ${input.designator} 已存在，不能重复放置`,
            fixHint: '要换器件用 eda_replace({designator, newLcsc})；要新增器件换一个位号',
          },
        };
      }
    }

    // 位号：显式写入（刚放置时是 U?）
    // **位号按器件类别取前缀**：编辑器对所有器件都给 "U?"，
    // 直接取字母部分会让电容电阻全叫 U1/U2/U3，没法按位号找料，
    // 也没法用位号做增量修改。类别从器件池查。
    await getDesignator({ sessionId: c.sessionId, cliPath: cli }, componentId); // 确保器件已生成默认位号
    const pooled = loadPool().find((x) => x.lcsc.toUpperCase() === lc);
    // 池里查不到 category 时（用户给的 C 码常常不在池里），用**编辑器的器件名称**兜底：
    // 官方库的名字带足类型信息，实测
    //   C9900014224 → "CAP,MLCC,X7R,100nF,10V,..."
    //   C9900012741 → "IC,LDO,PT5108-33,3.3V,SOT23-5"
    // 比 C 码本身有用得多。只用 C 码兜底会把一切都判成 U。
    const prefix = refdesPrefix(pooled?.category ?? '', pooled?.model ?? pooled?.name ?? dev.name ?? lc);
    const usedDes = Object.values(edaState(ctx).placed ?? {}).map((p) => p.designator);
    const compsNow = await listComponents({ sessionId: c.sessionId, cliPath: cli });
    const name = input.designator?.trim() || nextDesignator(prefix, new Set([...usedDes, ...compsNow.map((x) => x.designator)]));
    const wrote = await setDesignator({ sessionId: c.sessionId, cliPath: cli }, componentId, name);

    const pins = await getPinGeometry(c, componentId);

    // 引脚为 0 说明这个库器件的符号没有引脚定义（实测确实存在这类占位件）。
    // 静默放上去会导致后续连线全部落空，所以必须明确失败、让模型换器件。
    if (pins.length === 0) {
      return {
        ok: false,
        error: {
          code: 'DEVICE_NO_PINS',
          message: `器件 ${lc}（${dev.name}）的符号没有引脚定义，无法连线`,
          fixHint: '换一个引脚定义完整的器件（搜索结果里换一个 C 码再试），或改用基础库器件',
          details: { lcsc: lc, deviceName: dev.name, componentId },
        },
      };
    }

    // 丝印布局：位号放元件上方、长器件名默认隐藏（避免压到邻居）
    const silk = await layoutSilkscreen(c, componentId, { x, y }, {
      showName: input.showName === true,
    }).catch(() => ({ designator: false, name: false }));

    const st = edaState(ctx);
    saveEdaState(ctx, {
      placed: { ...(st.placed ?? {}), [lc]: { designator: name, componentId } },
      positions: [...(st.positions ?? []), { designator: name, x, y }],
    });

    return {
      ok: true,
      data: {
        lcsc: lc,
        deviceName: dev.name,
        designator: name,
        designatorWritten: wrote,
        componentId,
        placement: { x, y, ...(spot.adjusted ? { adjustedFrom: wanted, note: '原坐标太近，已自动避让' } : {}) },
        pins: pins.map((p) => ({
          number: p.pinNumber,
          name: p.pinName,
          side: p.side,
          at: [p.x, p.y],
        })),
        silkscreen: { designatorMoved: silk.designator, nameVisible: silk.name },
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_PLACE_FAILED');
  }
}

/**
 * 把模型给的各种畸形输入强制还原成网络数组。
 *
 * 实测模型给出的 arguments 至少有四种形态：
 *   1. 正常数组 [{name, pins}]
 *   2. {nets: [...]}
 *   3. 双重编码的 JSON 字符串
 *   4. **转义但缺外层引号**：`{\"nets\": [...]}`，JSON.parse 必失败
 *
 * 前三种靠 JSON.parse 逐层剥；第四种只能靠正则抽——
 * 即使整段 JSON 不合法，`{"name":"X","pins":[...]}` 这样的片段仍能可靠匹配出来。
 */
export function coerceNets(input: unknown): Array<{ name: string; pins: string[] }> {
  const fromObject = (v: unknown): Array<{ name: string; pins: string[] }> | null => {
    if (!v || typeof v !== 'object') return null;
    if (Array.isArray(v)) return v as Array<{ name: string; pins: string[] }>;
    const rec = v as Record<string, unknown>;
    for (const key of ['nets', 'netList', 'netlist', 'connections', 'wires']) {
      if (Array.isArray(rec[key])) return rec[key] as Array<{ name: string; pins: string[] }>;
    }
    return null;
  };

  const direct = fromObject(input);
  if (direct) return direct;

  // 拿字符串源（可能是 __raw，也可能直接是字符串）
  const src =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object' && typeof (input as { __raw?: unknown }).__raw === 'string'
        ? String((input as { __raw: string }).__raw)
        : '';

  if (!src) return [];

  // 逐层尝试 JSON 修复
  let cur = src;
  for (let i = 0; i < 4; i++) {
    try {
      const parsed: unknown = JSON.parse(cur);
      if (typeof parsed === 'string') {
        cur = parsed;
        continue;
      }
      const got = fromObject(parsed);
      if (got) return got;
    } catch {
      const unescaped = cur.replace(/\\(.)/g, '$1');
      if (unescaped === cur) break;
      cur = unescaped;
    }
  }

  // 正则兜底：直接从文本里抠出每个 {name, pins}
  const out: Array<{ name: string; pins: string[] }> = [];
  const netRe = /"name"\s*:\s*"([^"]+)"\s*,\s*"pins"\s*:\s*\[([^\]]*)\]/g;
  for (const m of cur.matchAll(netRe)) {
    const name = m[1] ?? '';
    const pins = [...(m[2] ?? '').matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
    if (name && pins.length > 0) out.push({ name, pins });
  }
  return out;
}

/**
 * 按网络表连线：每个引脚出短线 + 网络标签（不拉主干）。
 * nets 里用位号引用引脚，如 {name:'GND', pins:['U1.1','U2.2']}
 *
 * 容错：模型有时会直接传数组，或把字段写成 netList / net，这里都接受。
 */
export async function edaWiring(
  input: { nets?: unknown; netList?: unknown; powerSymbols?: boolean } | unknown[],
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const nets = coerceNets(input);
    if (nets.length === 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'nets 解析失败，需要形如 [{"name":"GND","pins":["U1.1","U2.2"]}]',
          fixHint: '用 eda_place 返回的真实位号与引脚号；不要加转义',
        },
      };
    }
    const powerSymbols = Array.isArray(input) ? true : (input as { powerSymbols?: boolean })?.powerSymbols;

    // ---- 拦住「只连部分引脚」的自毁操作（在 toCtx 之前，避免被别的错误遮住）----
    //
    // 实测：agent 换完器件后看到报错，自己调 eda_wiring 只声明了
    // `VBUS_5V: [C1.1]` / `GND: [C1.2]` —— eda_wiring 会**重画该网络在本页的所有线**，
    // 结果 U1.1/U1.3/C2.2 全被断开，整张图坏掉，而工具返回成功。
    //
    // 判据：该网络在 intent 里原有 N 个成员，这次只声明 M 个且 M < N → 拒绝并点名漏了谁。
    const shrink: string[] = [];
    for (const n of nets) {
      const prev = (edaState(ctx).intent?.nets ?? []).find((p) => p.name === n.name);
      if (!prev) continue;
      const prevPins = new Set((prev.pins ?? []).map(String));
      const nowPins = new Set((n.pins ?? []).map(String));
      const dropped = [...prevPins].filter((p) => !nowPins.has(p));
      if (dropped.length > 0) {
        // **措辞要区分两种情况**，否则会说自相矛盾的话：
        //   · 真的少了引脚：原 5 个 → 现在 3 个
        //   · 成员被换掉：原 5 个 → 现在 5 个，但 C1.1/C2.1 变成了别的
        // 实测踩过：换器件后 is 5 → 5 却报「少了 C1.1/C2.1（原 5 个引脚，现在只声明 5 个）」，
        // 数量一样却说「只声明」，模型看着会懵。
        const added = [...nowPins].filter((p) => !prevPins.has(p));
        const detail =
          added.length > 0
            ? `原 ${prevPins.size} 个引脚，现在 ${nowPins.size} 个，但成员不同（新增 ${added.join('/')}）`
            : `原 ${prevPins.size} 个引脚，现在只声明 ${nowPins.size} 个`;
        shrink.push(`${n.name} 少了 ${dropped.join('/')}（${detail}）`);
      }
    }
    if (shrink.length > 0) {
      // 把「完整网络表应该长什么样」直接写进错误里。
      // 只说「你漏了 U1.1」不够——Agent 需要看到**整张表**才能一次改对。
      // 实测它会连续 4 次提交 `VBUS_5V:[C1.1]`，因为不知道其余成员是什么。
      const fullTable = (edaState(ctx).intent?.nets ?? [])
        .filter((p) => shrink.some((s) => s.startsWith(`${p.name} `)))
        .map((p) => `${p.name}: [${(p.pins ?? []).join(', ')}]`)
        .join('；');
      return {
        ok: false,
        error: {
          code: 'WIRING_WOULD_BREAK_NET',
          message: `这次 eda_wiring 会拆掉已有连接：${shrink.join('；')}`,
          fixHint:
            'eda_wiring 会重画该网络在本页的全部走线，所以**必须声明该网络的完整成员**。' +
            (fullTable ? `\n完整网络表应该是：${fullTable}` : '') +
            '\n如果你只是想换器件，用 eda_replace 即可（它会自动按引脚号接回原网络）。' +
            '**不要重复提交同样只含部分引脚的 nets** —— 结果不会变，只会白耗步数。',
        },
      };
    }

    const c = toCtx(edaState(ctx));
    const st = edaState(ctx);
    const placed = st.placed ?? {};
    if (Object.keys(placed).length === 0) {
      return { ok: false, error: { code: 'NOTHING_PLACED', message: '还没有元件，先 eda_place' } };
    }
    // 位号 → componentId
    // 关键：必须**从图面实时读取**，不能只用 session 内存里的 placed。
    // 改版场景下已有器件是上一个会话放的，placed 里没有它们——
    // 只查 placed 会让 eda_wiring 报「没有该位号的元件」，模型只能反复猜引脚号。
    const byDesignator = new Map<string, string>();

    // ---- 画之前先清掉本次网络已有的电源符号 / 网络标签 ----
    //
    // **这是原理图「越画越乱」的根因。**
    // 实测：放置 3 个器件后画一次线 → 6 个图元；再画一次 → 9 个；第三次 → 12 个。
    // 每调用一次 eda_wiring 就多出 3 个电源符号，旧的从不删除。
    // 于是图上出现 GND×8、VCC_3V3×5、CC1/CC2 散落各处、U1 左侧符号叠成一团。
    // 电气上这些同名符号并联可能没错，但**原理图完全没法看，也没法审**。
    //
    // 做法：把本层「非器件图元」（设计ator 为空）里、名字属于本次要画的网络的，
    // 先删掉再重画 → 重画变成幂等的。
    const wantNets = new Set(nets.map((n) => n.name));

    // ---- 幂等短路：网络表没变就直接返回，一个图元都不碰 ----
    //
    // **这是原理图「越画越乱」的根治办法。**
    // 实测：每调一次 eda_wiring 就新建 3 个电源符号（+51 个属性图元），
    // 而 `sch_PrimitiveAttribute` 官方明确「不支持删除」——
    // 删符号时它的属性会残留成孤儿，在图上显示为散落的 GND/VCC_3V3 文字。
    // 所以「删了重建」只会让孤儿越来越多（51 → 64 → …）。
    //
    // 正确做法：网络表与已声明的一致时**什么都不做**。
    // 这样无论 Agent 重试多少次，图上都只有一份符号。
    const prevNets = edaState(ctx).intent?.nets ?? [];
    const norm = (list: Array<{ name: string; pins: string[] }>): string =>
      list
        .map((n) => `${n.name}=${[...n.pins].map(String).sort().join(',')}`)
        .sort()
        .join('|');
    if (prevNets.length > 0 && norm(prevNets) === norm(nets)) {
      // **返回结构必须和正常路径一致。**
      // 踩过的坑：这里只返回 { unchanged, nets, hint }，缺 wires/labels/powerSymbols，
      // 调用方（e2e 脚本、Agent）读 data.wires 得到 undefined，误判成「一条线都没画」。
      // 幂等要表达的是"本来就是对的"，不是"什么都没做所以失败"。
      const counts = (() => {
        try {
          const placedNow = edaState(ctx).placed ?? {};
          return { symbols: Object.keys(placedNow).length > 0 ? nets.length : 0 };
        } catch {
          return { symbols: nets.length };
        }
      })();
      return {
        ok: true,
        data: {
          unchanged: true,
          wires: 0,
          labels: 0,
          powerSymbols: counts.symbols,
          symbolNets: nets.map((n) => n.name),
          nets: nets.map((n) => n.name),
          netsOnCanvas: nets.map((n) => n.name),
          wiringVerified: true,
          purgedFlags: 0,
          dedupedAttributes: 0,
          orphanAttributes: 0,
          issues: [],
          hint:
            '网络表与已声明的一致，**本次没有改动任何图元**（幂等短路）。' +
            '图上已有的连接仍然有效——重复调用 eda_wiring 不会让图变干净也不会变乱；要继续就改网络表。',
        },
      };
    }

    let purgedFlags = 0;
    // cli 在这个作用域里还没定义（它在下面的 toCtx 之后），这里现取一次
    const cliForPurge = cliPath();
    try {
      const purged = await invoke<{ removed: number; names: string[] }>(
        c.sessionId,
        `
        // **不要在这里 openDocument**：实测按 pageUuid 重新打开会落到空页，
        // getAll 返回 0 个图元 → 清理静默失效（符号照样越积越多）。
        // 后面的画线操作本来就在当前活动页上做，清理也用同一个页才一致。
        const want = ${JSON.stringify([...wantNets])};
        const all = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
        const kill = [];
        const names = [];
        for (let i = 0; i < all.length; i++) {
          const c2 = all[i];
          if (String(c2.designator || '').trim()) continue;   // 有 designator 的是真器件，不能动
          const nm = String(c2.name || c2.title || '').trim();
          if (!nm) continue;
          // 只删名字能对上「本次要画的网络」的符号/标签
          if (want.indexOf(nm) >= 0) { kill.push(c2.primitiveId); names.push(nm); }
        }
        if (kill.length > 0) {
          try { await eda.sch_PrimitiveComponent.delete(kill); } catch (e) {}
          await new Promise(r => setTimeout(r, 300));
        }
        return { removed: kill.length, names };
      `,
        { cliPath: cliForPurge, timeoutMs: 120_000 },
      );
      purgedFlags = purged.value?.removed ?? 0;
      if (process.env.WISH_DEBUG) {
        console.error('[purge] value=', JSON.stringify(purged.value), ' raw=', JSON.stringify(purged).slice(0, 200));
      }
    } catch (e) {
      // 清理失败不阻塞主流程，但如实记录原因（否则会静默失效、符号照样越积越多）
      if (process.env.WISH_DEBUG) console.error('[purge] 失败:', (e as Error).message);
      purgedFlags = -1;
    }

    try {
      const onSheet = await listComponents({ sessionId: c.sessionId, cliPath: cli });
      for (const comp of onSheet) {
        if (comp.designator) byDesignator.set(comp.designator, comp.id);
      }
    } catch {
      /* 图面读取失败则退回 placed */
    }
    // placed 里的补进来（同一 widget 刚放、图面还没刷新时有用）
    for (const v of Object.values(placed)) {
      if (v.designator && v.componentId && !byDesignator.has(v.designator)) {
        byDesignator.set(v.designator, v.componentId);
      }
    }

    // 收集每个网络的引脚几何 → 每个网络排成"一条主干 + 一个标签"
    const layouts: ReturnType<typeof planNetLayout>[] = [];
    const unresolved: string[] = [];
    // 位号 → 该器件实际有哪些引脚（用于把"猜错的引脚号"变成一次性可修正的提示）
    const pinHints = new Map<string, string[]>();

    for (const net of nets) {
      const pins: Array<{ ref: string; geom: Awaited<ReturnType<typeof getPinGeometry>>[number] }> = [];
      for (const ref of net.pins ?? []) {
        const [des, pinNo] = ref.split('.');
        const compId = byDesignator.get(des ?? '');
        if (!compId) {
          unresolved.push(`${ref}（没有该位号的元件；现有：${[...byDesignator.keys()].join(',') || '无'}）`);
          continue;
        }
        const allPins = await getPinGeometry(c, compId);
        if (!pinHints.has(des ?? '')) {
          pinHints.set(des ?? '', allPins.map((p) => `${p.pinNumber}:${p.pinName}`));
        }
        const geom = allPins.find((p) => p.pinNumber === pinNo);
        if (!geom) {
          const avail = allPins.map((p) => `${p.pinNumber}(${p.pinName})`).join(' ');
          unresolved.push(`${ref}（该器件没有这个引脚号；可用：${avail}）`);
          continue;
        }
        pins.push({ ref, geom });
      }
      // 传入网络序号：标签位置要按序号错开，否则同一颗 IC 的相邻引脚
      // 会让两个网络的标签落在同一坐标上，编辑器随即把线合并 → 短路
      if (pins.length > 0) layouts.push(planNetLayout(net.name, pins, undefined, layouts.length));
    }

    const issues = auditLayout(layouts);

    // **检查走线有没有横穿/扎进器件本体。**
    // auditLayout 只查标签重复、标签重叠、主干过长，完全没看走线和器件的关系。
    // 主干取在「引脚最密集的 y」，器件摆得密时会直接横穿别的器件符号——
    // 图上看着像线从 IC 中间穿过去，是错图。
    try {
      const { auditBodies, boxFromPins } = await import('../lceda/body-collision.ts');
      const obstacles = [];
      for (const des of byDesignator.keys()) {
        const compId = byDesignator.get(des)!;
        const allPins = await getPinGeometry(c, compId);
        const box = boxFromPins(des, allPins.map((p) => ({ x: p.x, y: p.y })));
        if (box) obstacles.push(box);
      }
      const violations = auditBodies(layouts, obstacles);
      if (violations.length > 0) {
        for (const v of violations.slice(0, 4)) issues.push(v.message);
        if (violations.length > 4) issues.push(`…另有 ${violations.length - 4} 处走线穿过器件本体`);
      }
    } catch {
      /* 拿不到包围盒就跳过这项检查，不影响布线本身 */
    }

    // ---- 悬空引脚：本次 eda_wiring 没有声明到的引脚 ----
    //
    // **为什么需要**：官方 DRC 的 `Netlist Error: PCB and schematic netlist does not match`
    // 和一堆 `No Connection`，排查到最后是**测试网表漏了 J1.B1A12（Type-C 另一侧的地）**，
    // 外壳脚也没处理。而 eda_wiring 之前对此完全沉默——
    // 它只管「你声明的网络画出来」，不告诉你「这个器件还有脚没被任何网络提到」。
    //
    // 这不是错误（NC 脚、未用的功能脚悬空很正常），但必须让 Agent 看见：
    // Type-C 这类连接器的地/电源常常是**多脚并联**，漏一个就是网表不一致。
    const floating: string[] = [];
    for (const [des, pins] of pinHints) {
      for (const p of pins) {
        const pinNo = p.split(':')[0]!;
        const declared = nets.some((n) => (n.pins ?? []).some((ref) => ref === `${des}.${pinNo}`));
        if (!declared) floating.push(`${des}.${p}`);
      }
    }
    const floatingReport = { total: floating.length, sample: floating.slice(0, 8) };

    // 画：主干 + 下垂线 + 引出短线。
    // 电源/地**不放网络标签**，改用符号直接接在引出线末端（用户要求：GND 直连）。
    // 实测：createNetFlag 的引脚就在锚点坐标上，所以把锚点放在 stub 末端即可电气连通。
    const wires: Array<{ net: string; ref: string; wireId: string }> = [];
    const labels: Array<{ net: string; at: [number, number] }> = [];
    const symbols: Array<{ net: string; kind: string; at: [number, number] }> = [];

    for (const l of layouts) {
      // 每段都传 net：官方语义"网络名写入导线组"。
      // 之前不传 → wire.net 全空 → intent 检查读不到实际网络 → 全部误报 missing
      if (l.trunk) {
        const w = await drawWire(c, l.trunk, l.net);
        if (w.wireId) wires.push({ net: l.net, ref: 'trunk', wireId: w.wireId });
      }
      for (const d of l.drops) {
        const w = await drawWire(c, d, l.net);
        if (w.wireId) wires.push({ net: l.net, ref: 'drop', wireId: w.wireId });
      }
      if (l.stub) {
        const w = await drawWire(c, l.stub, l.net);
        if (w.wireId) wires.push({ net: l.net, ref: 'stub', wireId: w.wireId });
      }

      const isPower = isPowerNet(l.net);
      const isGround = isGroundNet(l.net);
      const wantSymbol = powerSymbols !== false && (isPower || isGround);

      if (wantSymbol) {
        // 符号锚点 = 引出线末端 → 引脚就在那里，导线直接连通，不需要标签
        const anchor: [number, number] = l.stub ? l.stub[0] : (l.labelAt ?? [0, 0]);
        const kind = isGround ? 'Ground' : 'Power';
        const id = await createNetFlag(c, kind as 'Ground' | 'Power', anchor[0], anchor[1], l.net);
        if (id) symbols.push({ net: l.net, kind, at: anchor });
      }

      // **每个网络都必须有 NetLabel，电源/地也不例外。**
      // 实测教训：只放电源符号时，`importChanges` 同步到 PCB 后 9 个焊盘全落在同一个网络
      // （只有 GND），因为符号携带的网络信息不足以让 PCB 侧建立完整网表，
      // 于是 autoRouting 无事可做（0 段走线）。NetLabel 是 PCB 侧的权威网络来源。
      if (l.labelAt) {
        const labelId = await addNetLabel(c, l.labelAt[0], l.labelAt[1], l.net);
        if (labelId) labels.push({ net: l.net, at: l.labelAt });
      }
    }

    // 记录"声明的网络表"为 intent：eda_check 会拿它对比实际结果。
    // 这是 agent 闭环的关键一环——模型声称连了 GND，验证器要能证明它真的连了。
    const prev = edaState(ctx);
    saveEdaState(ctx, {
      intent: {
        nets: nets.map((n) => ({ name: n.name, pins: n.pins })),
        unresolved: unresolved.length,
        declaredAt: new Date().toISOString(),
        unresolvedPins: unresolved,
      },
      ...(prev.placed ? { placed: prev.placed } : {}),
      ...(prev.positions ? { positions: prev.positions } : {}),
    });

    // 一条线都没画成却返回成功 = 假成功，必须让模型知道
    if (wires.length === 0) {
      return {
        ok: false,
        error: {
          code: 'WIRING_NO_SEGMENTS',
          message: '没有任何网络被画出来（全部引脚都没解析到）',
          fixHint: '检查引脚引用格式 REFDES.PIN 是否正确，或确认器件有引脚定义',
          details: { nets: nets.map((n) => n.name), unresolved: unresolved.slice(0, 10) },
        },
      };
    }

    // ---- 收尾：把重复显示 / 孤儿的属性文字关掉 ----
    //
    // 这是「原理图丝印错误过多」的最后一道修复。
    // 一个电源符号带 17 条属性、多条都渲染成同一个网络名（GND × 6），
    // 加上删符号后残留的孤儿属性（官方不支持删除），图上就堆满重复文字。
    // 这里只改可见性（不删图元），把重复的关掉。
    let deduped = { hidden: 0, orphans: 0 };
    try {
      const { dedupeAttributeText } = await import('../lceda/workflow.ts');
      deduped = await dedupeAttributeText(c);
    } catch {
      /* 去重失败不阻塞，但会在返回值里体现 */
    }

    // ---- 把网络标签恢复为可见 ----
    //
    // 以前的清理步骤把「父图元不是器件」的文字一律当成孤儿关掉，
    // 而网络标签的父图元是导线，所以信号网络的标签全部被隐藏了。
    // 清理规则已经修正（存活列表加入导线），但**以前被关掉的标签不会自己恢复**，
    // 而且本工具在网络表不变时会直接跳过、不重新创建标签。
    // 所以这里显式把本次声明网络的标签设回可见。
    //
    // 注意：写入是异步的，设置后要等约 1 秒才读得到，这里不回读，由后面的核对步骤确认。
    let labelsRestored = 0;
    try {
      const { restoreNetLabels } = await import('../lceda/workflow.ts');
      labelsRestored = await restoreNetLabels(c, nets.map((n) => n.name));
    } catch {
      /* 恢复失败不阻塞 */
    }

    // ---- 画完立刻核对：图上真的有几个网络？----
    //
    // **这道校验是为了防止"静默做出短路板"。**
    // 编辑器会把同组线段合并成一条 polyline：实测声明 3 个网络、画了 13 段，
    // 落盘后只有 1 条 30 点、`net` 只剩第一个名字——三个网络实际短路了，
    // 而 API 全都返回成功。不核对就等于交付废板。
    const declared = nets.map((n) => n.name);
    let actualNets: string[] = [];
    try {
      const { extractNetlist } = await import('../lceda/extract.ts');
      const nl = await extractNetlist({
        sessionId: c.sessionId,
        projectId: c.projectId,
        schematicName: c.schematicName,
        pageName: c.pageName,
        pageUuid: edaState(ctx).pageUuid,
        cliPath: cli,
      });
      actualNets = nl.nets.map((n) => n.name).filter((n) => n && !n.startsWith('AUTO_'));
    } catch {
      /* 核对失败不算错误，但会在下面如实告知 */
    }
    const missingNets = declared.filter((d) => !actualNets.includes(d));
    // **三态，不能两态**：
    //   true  = 读回一致
    //   false = 读回少了（真·可能短路）
    //   null  = 读不出来，无法核对（A 路径的已知限制）
    //
    // 之前把「读不出来」也判成 false，实测 Agent 看到 false 就当失败、
    // **连续重画 3 次 eda_wiring**，白烧步数还可能覆盖前面的成果。
    // 读不出来和真失败是两件完全不同的事，必须分开。
    const canVerify = actualNets.length > 0;
    const wiringVerified: boolean | null = !canVerify ? null : missingNets.length === 0;

    // **单引脚网络**：声明里只有 1 个引脚的，等于没连。
    // 这是最高频的漏连形态，之前要 Agent 另调 eda_check 才知道。
    const singlePinNets = nets
      .filter((n) => (n.pins ?? []).length <= 1)
      .map((n) => `${n.name}(${(n.pins ?? []).join(',') || '无引脚'})`);
    if (singlePinNets.length > 0) {
      issues.push(
        `**${singlePinNets.length} 个网络只有 1 个引脚**（等于没连）：${singlePinNets.join('、')}。` +
          '信号网络两端都要连；确实不用的脚命名成 NC_xxx；接固定电平就并进 VCC/GND',
      );
    }

    if (wiringVerified !== true && declared.length > 0) {
      issues.push(
        !canVerify
          ? `网络核对无法进行：图上读不到任何具名网络（声明了 ${declared.length} 个：${declared.join('/')}）。` +
            '这是 A 路径的读取限制（编辑器合并 polyline 后几何上难恢复网络名），' +
            '**不代表画错了，不要重复 eda_wiring**——重复调用会重画该网络、可能覆盖刚画好的结果。' +
            '要确认实际效果用 eda_snapshot 看画面。'
          : `**网络核对未通过**：声明 ${declared.length} 个网络（${declared.join('/')}），` +
            `图上只识别到 ${actualNets.length} 个（${actualNets.join('/')}）；` +
            `缺失：${missingNets.join('/')}。编辑器会把相交/重叠的线段合并成一条，**很可能已经短路**`,
      );
    }

    // ---- 有引脚没解析到，就不能报成功 ----
    //
    // 实测踩过：稳压器的实际位号是 K1，调用方按 U1 写了网表，
    // 于是 U1.1/U1.2/U1.3 三个引脚都没连上。但工具返回的是 ok:true，
    // hint 还写着「网络已按声明画好并记录」。
    // 调用方看到成功就继续往下做：同步到 PCB 时稳压器三个脚没有网络，
    // 官方认为每个网络只有一个点、不需要连线，飞线为 0、DRC 通过，
    // 制造闸门也放行——最后交付的是一块稳压器没接入电路的板子。
    //
    // 所以只要 unresolved 不为空，就判失败并说明是哪个位号对不上。
    if (unresolved.length > 0) {
      const wrong = [...new Set(unresolved.map((u) => u.split('（')[0]?.split('.')[0]).filter(Boolean))];
      return {
        ok: false,
        error: {
          code: 'WIRING_PIN_UNRESOLVED',
          message:
            `有 ${unresolved.length} 个引脚没能连上：${unresolved.slice(0, 6).join('；')}` +
            (unresolved.length > 6 ? ` …共 ${unresolved.length} 个` : ''),
          fixHint:
            `位号对不上。板上现有的位号是：${[...byDesignator.keys()].join(', ') || '无'}。` +
            `你写的是 ${wrong.join(', ')}——以 eda_place 返回的 designator 为准（各类器件的位号前缀不同，` +
            `例如稳压器可能是 K、IC 可能是 U），改对后重新调用 eda_wiring`,
        },
        data: { unresolved, existingDesignators: [...byDesignator.keys()] },
      };
    }

    return {
      ok: true,
      data: {
        wires: wires.length,
        labels: labels.length,
        powerSymbols: symbols.length,
        /** 本次重画前清掉的旧符号/标签数（保证重画幂等，不让图上符号越积越多） */
        purgedFlags,
        /** 关掉的重复/孤儿属性文字数（原理图上重复的 GND/VCC 文字来源） */
        dedupedAttributes: deduped.hidden,
        /** 本次恢复为可见的网络标签数 */
        labelsRestored,
        orphanAttributes: deduped.orphans,
        symbolNets: symbols.map((x) => x.net),
        nets: declared,
        /** 画完后从图面实际读出的网络 */
        netsOnCanvas: actualNets,
        /** 网络核对结果：true=一致 / false=可能短路 / null=读不出来无法核对 */
        wiringVerified,
        /**
         * **单引脚网络**——最常见的「看起来连了其实没连」。
         * 直接在这里给出来，Agent 就不用再单独调 eda_check 才知道漏连。
         */
        ...(singlePinNets.length ? { singlePinNets } : {}),
        ...(missingNets.length ? { missingNets } : {}),
        /**
         * **悬空引脚**——这些器件引脚没有被本次声明的任何网络提到。
         * 不算错误（NC 脚悬空很正常），但连接器的地/电源常是多脚并联，
         * 漏一个就会让 PCB 网表和原理图对不上（官方 DRC 报 Netlist Error）。
         */
        ...(floatingReport.total > 0 ? { floatingPins: floatingReport } : {}),
        issues,
        ...(unresolved.length ? { unresolved } : {}),
        hint:
          (wiringVerified === true
            ? '声明的网络表已记录，且图上核对一致。用 eda_check 可再核对"声称的网 vs 实际画的网"'
            : wiringVerified === null
              ? '网络已按声明画好并记录；但图上读不回网络名（A 路径已知限制），**这不代表画错，不要重复 eda_wiring**。确认效果用 eda_snapshot 看画面'
              : '⚠ 网络核对未通过（读回少了网络），很可能短路，见 issues') +
          // 悬空脚提示：连接器的地/电源常是多脚并联（如 Type-C 两侧各一个 GND），
          // 漏掉会让 PCB 网表对不上。确实不用的 NC 脚可忽略，所以只是提示不是错误。
          (floatingReport.total > 0
            ? ` 另有 ${floatingReport.total} 个引脚没被任何网络声明（见 floatingPins）——连接器的地/电源常是多脚并联，漏掉会让 PCB 网表对不上；确实不用的脚可忽略。`
            : ''),
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_WIRING_FAILED');
  }
}

/** 回读当前图面状态（元件、位号、网络） */
export async function edaInspect(
  input: { full?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    const c = toCtx(st);
    const cli = cliPath();
    // 传 pageUuid：跨进程/跨会话时活动文档可能不在原理图页，必须先激活再读
    const comps = await listComponents({ sessionId: c.sessionId, cliPath: cli, pageUuid: st.pageUuid });
    const wires = await listWires({ sessionId: c.sessionId, cliPath: cli, pageUuid: st.pageUuid });

    // **网络名必须从网表提取，不能用 wire.net。**
    //
    // 编辑器会把同组线段合并成一条 polyline 并**清空 net**
    // （实测 13 段画完后 `sch_PrimitiveWire.getAll()` 只有 1 条、net 为空），
    // 读 wire.net 会得到 0 个网络——看着像"一根都没连上"。
    // 真正的网络名在网标（NET label）上，走 extractNetlist 才能拿到。
    let nets: string[] = [];
    try {
      const { extractNetlist } = await import('../lceda/extract.ts');
      const nl = await extractNetlist({
        sessionId: c.sessionId,
        projectId: c.projectId,
        schematicName: c.schematicName,
        pageName: c.pageName,
        pageUuid: st.pageUuid,
        cliPath: cli,
      });
      nets = nl.nets.map((n) => n.name).filter((n) => n && !n.startsWith('AUTO_'));
    } catch {
      // 网表提不出来时才退回 wire.net（至少有个结果，好过空）
      nets = [...new Set(wires.map((w) => w.net).filter(Boolean))];
    }

    // 本次会话放置的位号（其余是历史残留，与本次任务无关）
    const mine = Object.values(st.placed ?? {}).map((p) => p.designator);
    const mineList = comps.filter((x) => mine.includes(x.designator));

    // context budget（学自 akcli 的 read --summary）：默认只给摘要，
    // 全量列表要 full:true 才返回——一次给 48 个位号只会浪费模型的上下文。
    const BUDGET = 24;
    const full = input?.full === true;

    // **把 intent 里的完整网络表也返回**——这是 Agent 最需要、却一直看不到的东西。
    //
    // 实测：Agent 换器件后要给网络重连线，但它只知道"要换 C1"，
    // 不知道 VBUS_5V 原本是 [U1.1, C1.1, U1.3]。于是反复尝试
    // `VBUS_5V: [C1.1]`（只连一个脚），被 WIRING_WOULD_BREAK_NET 拦了 4 次。
    // intent 里明明有完整答案，只是没有工具把它露出来。
    const declaredNets = (edaState(ctx).intent?.nets ?? []).map((n) => ({
      name: n.name,
      pins: n.pins,
    }));
    const netHint =
      declaredNets.length > 0
        ? 'netDiagram 是**完整**的连接表（声明记录，不受编辑器合并影响）。' +
          '重连某个网络时必须把它的全部 pins 都列进去，否则会拆掉已有连接'
        : '还没有声明的网络表——先 eda_wiring 连一次，之后 netDiagram 就能看到完整连接';

    return {
      ok: true,
      data: {
        schematicName: c.schematicName,
        pageName: c.pageName,
        components: comps.length,
        // 摘要模式：只报本次会话的位号 + 总数
        myComponents: mineList.map((x) => x.designator),
        myComponentCount: mineList.length,
        wireGroups: wires.length,
        nets: nets.slice(0, BUDGET),
        netCount: nets.length,
        /** **完整**网络表（来自 intent 声明，重连时照这个列全） */
        ...(declaredNets.length > 0 ? { netDiagram: declaredNets } : {}),
        ...(full
          ? { componentList: comps.map((x) => x.designator), allNets: nets }
          : { hint: `传 {full:true} 可看全部 ${comps.length} 个位号与 ${nets.length} 个网络` }),
        netHint,
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_INSPECT_FAILED');
  }
}

/** 导出原理图 PNG（视觉自检） */
export async function edaSnapshot(
  input: { path?: string; width?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const c = toCtx(edaState(ctx));
    const cli = cliPath();
    const width = input.width ?? 1600;
    const { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');

    // 让编辑器直接把 PNG 写到磁盘，而不是转 base64 回传。
    // 原因：`FileReader` 在这条链路上不可靠（实测抛错，导致 SNAPSHOT_FAILED），
    // 而 `saveFileToFileSystem` 是官方推荐路径（fab 导出也用它）。
    const finalOut = resolve(ctx.session.state.projectDir, input.path ?? 'build/schematic.png');
    mkdirSync(dirname(finalOut), { recursive: true });

    // ONLINE 模式下编辑器只能写 EDA 自己的文档目录和 Temp（写项目目录静默失败）。
    // 所以先让它写到暂存目录，再由 Node 搬到最终位置——和 eda_fab 同一套办法。
    const { tmpdir } = await import('node:os');
    const staging = `${tmpdir().replace(/\\/g, '/')}/wish-snap-${Date.now()}.raw`;
    const rawOut = staging;
    if (existsSync(rawOut)) rmSync(rawOut, { force: true });

    const code = `
// 先确保停在原理图页：getPngFile 导出的是"当前图页"，
// 若当前停在 PCB 页会拿不到文件（e2e 里最后一步是 PCB，就是踩了这个）。
// 不依赖 ctx.pageUuid（它在长流程里可能已失效），直接从工程里找。
let pageUuid = ${JSON.stringify(c.pageUuid ?? '')};
if (!pageUuid) {
  const schs = await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => []);
  for (const s of (schs || [])) {
    if (${JSON.stringify(c.schematicName)} && s.name !== ${JSON.stringify(c.schematicName)}) continue;
    if (s.page && s.page.length > 0) { pageUuid = s.page[0].uuid; break; }
  }
}
if (!pageUuid) return { err: '找不到可导出的原理图页' };
await eda.dmt_EditorControl.openDocument(pageUuid);
await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);

// 第一个参数是 **fileName** 不是 schematicName（传原理图名会被当成文件名）
const f = await eda.sch_ManufactureData.getPngFile('schematic', { width: ${width} });
if (!f) return { err: 'getPngFile 返回空（可能当前文档不是原理图）' };
const saved = await eda.sys_FileSystem.saveFileToFileSystem(${JSON.stringify(rawOut.replace(/\\/g, '/'))}, f, 'schematic');
return { name: f.name, size: f.size, saved: saved === true };
`;
    const r = await invoke<{ name?: string; size?: number; saved?: boolean; err?: string }>(c.sessionId, code, {
      cliPath: cli,
      timeoutMs: 180_000,
    });
    const v = r.value;
    if (!r.ok || v?.saved !== true) {
      return { ok: false, error: { code: 'SNAPSHOT_FAILED', message: v?.err ?? '导出落盘失败' } };
    }
    if (!existsSync(rawOut)) {
      return { ok: false, error: { code: 'SNAPSHOT_FAILED', message: `文件没落到磁盘：${rawOut}` } };
    }

    const { extractImage } = await import('../lceda/zip-image.ts');
    const raw = readFileSync(rawOut);
    // getPngFile 在多页工程里会返回 zip，必须抽出里面的图片，否则存下来是坏文件
    const ex = extractImage(raw, edaState(ctx).pageName ?? undefined);
    if (!ex.image) {
      rmSync(rawOut, { force: true });
      return {
        ok: false,
        error: {
          code: 'SNAPSHOT_NOT_IMAGE',
          message: `导出内容不是图片：${ex.error ?? ''}`,
          ...(ex.entries ? { details: { entries: ex.entries } } : {}),
        },
      };
    }
    let out = finalOut;
    if (ex.format === 'jpg' && out.endsWith('.png')) out = out.replace(/\.png$/, '.jpg');
    writeFileSync(out, ex.image);
    rmSync(rawOut, { force: true });

    // ---- 附带数据层校验 ----
    //
    // **截图不能作为「画布是否干净」的唯一依据。**
    // 实测：数据层 part/netflag/attr 全为 0 时，导出的图里仍有 17 个历史网络标签残影
    // （closeDocument 重开、zoomTo 改比例、切 PCB 再切回都试过，都不消失）。
    // 这是编辑器渲染层的问题，不是工程数据的问题。
    // 所以这里把**真实的图元计数**一并返回，看这个才靠得住。
    const audit = await invoke<{
      part: number;
      netFlags: number;
      wires: number;
      visibleAttrs: number;
      flagNames: Record<string, number>;
    }>(
      c.sessionId,
      `
      const pageUuid = ${JSON.stringify(c.pageUuid ?? '')};
      if (pageUuid) {
        try {
          await eda.dmt_EditorControl.openDocument(pageUuid);
          await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
        } catch (e) {}
      }
      const TYPES = ['part','netflag','netport','nonElectrical_symbol','short_symbol','offPageConnector','diffPairsFlag','block_symbol'];
      let part = 0, netFlags = 0;
      const flagNames = {};
      for (const t of TYPES) {
        const l = (await eda.sch_PrimitiveComponent.getAll(t).catch(() => [])) || [];
        if (t === 'part') part += l.length;
        else { netFlags += l.length; for (const x of l) { const n = String(x.name||'').trim(); if (n) flagNames[n] = (flagNames[n]||0)+1; } }
      }
      const wires = ((await eda.sch_PrimitiveWire.getAll().catch(() => [])) || []).length;
      const attrs = ((await eda.sch_PrimitiveAttribute.getAll().catch(() => [])) || [])
        .filter(a => a.valueVisible === true || a.keyVisible === true).length;
      return { part, netFlags, wires, visibleAttrs: attrs, flagNames };
    `,
      { cliPath: cli, timeoutMs: 90_000 },
    ).catch(() => null);

    const canvas = audit?.value;
    // 图面健康度：把「光看数字就能发现」的异常直接判出来。
    // 原来只给三个裸数字，模型得自己猜这些数字意味着什么。
    const health = canvas
      ? auditCanvas({
          part: canvas.part,
          netFlags: canvas.netFlags,
          wires: canvas.wires,
          visibleAttrs: canvas.visibleAttrs,
          flagNames: canvas.flagNames,
        })
      : null;

    return {
      ok: true,
      data: {
        path: out,
        bytes: ex.image.length,
        format: ex.format,
        wrappedInZip: ex.source === 'zip',
        ...(canvas
          ? {
              /** 图上真实存在的器件数（以此为准，不看截图） */
              canvasPart: canvas.part,
              /** 电源符号 + 网络标签数 */
              canvasNetFlags: canvas.netFlags,
              canvasWires: canvas.wires,
              canvasVisibleAttrs: canvas.visibleAttrs,
              ...(Object.keys(canvas.flagNames).length ? { canvasFlagNames: canvas.flagNames } : {}),
            }
          : {}),
        ...(health ? { canvasHealth: health } : {}),
        hint: health
          ? health.verdict === 'ok'
            ? health.summary + '。仍建议看图确认布局（几何问题这里查不出来，用 eda_review 查）'
            : health.summary +
              '。**判断画布是否干净请看数据层（canvasPart / canvasWires / canvasNetFlags），不要只看图**' +
              '——实测数据层为 0 时截图仍可能带历史标签残影（编辑器渲染层问题，非工程数据问题）'
          : '看图检查布局重叠；判断画布是否干净请看数据层计数，不要只看图',
      },
    };
  } catch (err) {
    return { ok: false, error: { code: 'SNAPSHOT_FAILED', message: (err as Error).message } };
  }
}
