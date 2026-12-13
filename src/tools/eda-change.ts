/**
 * 增量改版：在既有原理图上精确修改，不重画整张图。
 *
 * 为什么需要：需求变了（换器件、删功能、改网络）时，重画会丢掉已锁定的布局与已确认的连接。
 * A 路径的做法是**只动受影响的部分**：删指定器件、删指定网络、保留其余一切。
 *
 * 实测要点：
 *  · `sch_PrimitiveComponent.delete(ids)` —— 器件删除，传 primitiveId 或对象
 *  · `sch_PrimitiveWire.delete(ids)` —— 导线删除（方法名是 delete，不是 remove）
 *  · 删器件**不会**连带删掉它的导线，会留下悬空线 → 必须单独清理
 *  · 所有操作前要 `openDocument` + `waitForDocumentReady`（官方警告：未就绪会静默失败）
 */

import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import { readLocalPart } from '../lib/partlib/local-lib.ts';
import { findSubstitutes } from '../lib/partlib/substitute.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  schematicUuid?: string;
  boardName?: string;
  intent?: { nets: Array<{ name: string; pins: string[] }> };
  placed?: Record<string, { designator: string; componentId: string }>;
  positions?: Array<{ designator: string; x: number; y: number }>;
};

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function saveEdaState(ctx: ToolContext, patch: Partial<EdaState>): void {
  const design = (ctx.session.state.design as object | null) ?? {};
  ctx.session.state.design = { ...design, eda: { ...edaState(ctx), ...patch } };
}

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

export type RemoveResult = {
  removedComponents: string[];
  /** 每个位号实际删除了几个（位号可能重名） */
  removedCounts?: Record<string, number>;
  removedWires: number;
  notFound: string[];
  remaining: { components: number; wires: number };
  freedNets: string[];
  warnings: string[];
};

/**
 * 删除指定位号的器件（及其关联导线）。
 *
 * `cleanWires`（默认 true）会尝试删掉这些器件的引脚坐标所在的所有导线——
 * 否则会留下悬空线，DRC 报错、ERC 也会乱。
 */
export async function edaRemove(
  input: { designators?: string[]; cleanWires?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '还没有工程上下文，先调用 eda_project' } };
    }
    const targets = (input.designators ?? []).map((d) => d.trim()).filter(Boolean);
    if (targets.length === 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'designators 不能为空，例如 ["U1","C2"]',
          fixHint: '用 eda_inspect 查当前有哪些位号',
        },
      };
    }
    const cleanWires = input.cleanWires !== false;
    const cli = cliPath();

    const r = await invoke<{
      ok: boolean;
      reason?: string;
      removed?: string[];
      notFound?: string[];
      removedWires?: number;
      remainingComponents?: number;
      remainingWires?: number;
      freedNets?: string[];
      removedCounts?: Record<string, number>;
    }>(st.sessionId, `
      // 1) 激活原理图页并等就绪
      const pageUuid = ${JSON.stringify(st.pageUuid ?? '')};
      if (pageUuid) {
        await eda.dmt_EditorControl.openDocument(pageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
      }

      const want = ${JSON.stringify(targets)};
      const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];

      // 2) 定位目标器件
      // 注意：位号可能重名（重复放置会产生多个 U1），必须收集**全部**同名器件，
      // 只删第一个会让用户以为删干净了、实际留了一堆。
      const hits = [];
      const notFound = [];
      const counts = {};
      for (const d of want) {
        const matches = comps.filter(x => (x.designator || '') === d);
        if (matches.length === 0) { notFound.push(d); continue; }
        counts[d] = matches.length;
        for (const c of matches) hits.push({ d, id: c.primitiveId, x: c.x, y: c.y });
      }
      if (hits.length === 0) return { ok: false, reason: '没有找到任何指定位号的器件', notFound };

      // 3) 取每个器件的引脚坐标（用于清理导线）
      const pinPoints = [];
      for (const h of hits) {
        try {
          const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(h.id);
          for (const p of (pins || [])) pinPoints.push([Number(p.x), Number(p.y)]);
        } catch (e) {}
      }

      // 4) 先删导线（按端点坐标匹配），再删器件
      let removedWires = 0;
      const freedNets = new Set();
      if (${cleanWires}) {
        try {
          const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
          const toDelete = [];
          for (const w of wires) {
            const line = w.line || [];
            // line 是扁平数组 [x1,y1,x2,y2] 或多点
            const pts = [];
            for (let i = 0; i + 1 < line.length; i += 2) pts.push([Number(line[i]), Number(line[i+1])]);
            const touch = pts.some(([x, y]) => pinPoints.some(([px, py]) => Math.abs(px - x) < 0.6 && Math.abs(py - y) < 0.6));
            if (touch) {
              toDelete.push(w.primitiveId);
              if (w.net) freedNets.add(w.net);
            }
          }
          if (toDelete.length > 0) {
            await eda.sch_PrimitiveWire.delete(toDelete);
            removedWires = toDelete.length;
          }
        } catch (e) {}
      }

      // 5) 删器件
      let removed = [];
      let removedCounts = {};
      try {
        await eda.sch_PrimitiveComponent.delete(hits.map(h => h.id));
        removed = hits.map(h => h.d);
        removedCounts = counts;
      } catch (e) {
        return { ok: false, reason: '删除器件失败：' + String(e && e.message ? e.message : e).slice(0, 180) };
      }

      await new Promise(r => setTimeout(r, 600));
      const comps2 = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
      const wires2 = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];

      return {
        ok: true, removed, notFound, removedWires, removedCounts,
        remainingComponents: comps2.filter(c => (c.designator || '').length > 0).length,
        remainingWires: wires2.length,
        freedNets: Array.from(freedNets),
      };
    `, { cliPath: cli, timeoutMs: 120_000 });

    const v = r.value;
    if (!r.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'EDA_REMOVE_FAILED',
          message: v?.reason ?? JSON.stringify(r.error).slice(0, 250),
          ...(v?.notFound ? { details: { notFound: v.notFound } } : {}),
        },
      };
    }

    // 6) 更新 session 的 placed / intent（被删的器件不能留在上下文里）
    const removedSet = new Set(v.removed ?? []);
    const placed = { ...(st.placed ?? {}) };
    for (const [lcsc, info] of Object.entries(placed)) {
      if (removedSet.has(info.designator)) delete placed[lcsc];
    }
    const positions = st.positions?.filter(position => !removedSet.has(position.designator));
    saveEdaState(ctx, { placed, ...(positions ? { positions } : {}) });

    const warnings: string[] = [];
    if ((v.notFound ?? []).length > 0) warnings.push(`未找到：${(v.notFound ?? []).join(', ')}`);
    if ((v.removedWires ?? 0) === 0 && cleanWires) {
      warnings.push('没有删到导线——可能这些器件本来就没连线，或导线端点与引脚坐标有偏差');
    }

    const removed = [...new Set(v.removed ?? [])];

    // **同步更新 intent**：删掉的器件要从声明的网络表里摘出去，
    // 否则后续 eda_replace / eda_check 会拿不存在的位号去重连。
    // intent 是「Agent 自己记住画了什么」的权威记录，必须跟着变更走。
    const prevIntent = edaState(ctx).intent;
    if (prevIntent && prevIntent.nets.length > 0 && removed.length > 0) {
      const gone = new Set(removed);
      const nextNets = prevIntent.nets
        .map((n) => ({ ...n, pins: n.pins.filter((p) => !gone.has(String(p).split('.')[0]!)) }))
        .filter((n) => n.pins.length > 0);
      saveEdaState(ctx, {
        intent: {
          ...prevIntent,
          nets: nextNets,
          declaredAt: new Date().toISOString(),
        },
      });
    }

    return {
      ok: true,
      data: {
        removedComponents: removed,
        removedCounts: v.removedCounts ?? {},
        removedWires: v.removedWires ?? 0,
        notFound: v.notFound ?? [],
        remaining: {
          components: v.remainingComponents ?? 0,
          wires: v.remainingWires ?? 0,
        },
        freedNets: v.freedNets ?? [],
        warnings,
        hint: '删除后建议 eda_check 或重画受影响网络的 eda_wiring',
      } satisfies RemoveResult,
    };
  } catch (err) {
    return toolFailure(err, 'EDA_REMOVE_FAILED');
  }
}

/**
 * 替换器件：删旧的、放新的，并保留位号。
 *
 * 这是最典型的增量改版动作（"把 LDO 换成另一款"）。
 */
export async function edaReplace(
  input: { designator: string; newLcsc: string },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const designator = (input.designator ?? '').trim();
    const newLcsc = (input.newLcsc ?? '').trim().toUpperCase();
    if (!designator || !/^C\d+$/.test(newLcsc)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: '需要 {designator:"U1", newLcsc:"C1234"}',
        },
      };
    }

    // 先查旧器件位置（新器件放在同一位置）
    const cli = cliPath();

    // **替换前先把旧器件的「引脚 → 网络」记下来**，替换后按引脚号接回去。
    //
    // 原来替换完只说一句「原连线被清理，需要重新 eda_wiring」——那等于让 Agent
    // 重画整张图，位号/坐标/其他网络全可能被动到，根本不是增量修改。
    // 记下映射后只需要重连这个器件涉及的几个网络，其余部分一个字节都不动。
    const oldNetmap = new Map<string, string>(); // 引脚号 → 网络名

    // **第一优先：从 intent（自己声明的网络表）读**。
    //
    // 为什么不能只靠几何：编辑器会把同组线段合并成一条 polyline 并清空 net，
    // 实测声明 3 个网络、画了 13 段，图面只能读回 0~1 个具名网络。
    // 也就是说「事后从图上猜网络」这条路在多网络场景下不可靠。
    //
    // 但 Agent 自己画的时候就把网络表记进了 session.state.design.eda.intent ——
    // 这是**权威记录**，不受编辑器合并影响。增量修改优先用它。
    //
    // **但 intent 可能是过时的**：它存在磁盘上（session.json），跨会话还在；
    // 如果用户在这之间手工删过器件、或换了另一个工程，intent 里的位号引用就失效了。
    // 用过时的 intent 去重连 = 把器件接到不存在的网络上。
    // 所以先校验：intent 里提到的位号必须都还在当前图面上。
    const rawIntentNets = edaState(ctx).intent?.nets ?? [];
    let intentStale: string | null = null;
    if (rawIntentNets.length > 0) {
      const onCanvas = await invoke<{ des: string[] }>(st.sessionId, `
        const pageUuid = ${JSON.stringify(st.pageUuid ?? '')};
        if (pageUuid) {
          await eda.dmt_EditorControl.openDocument(pageUuid);
          await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
        }
        const cs = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
        return { des: cs.filter(c => (c.designator || '').trim()).map(c => String(c.designator).trim()) };
      `, { cliPath: cli, timeoutMs: 60_000 }).catch(() => null);
      const present = new Set(onCanvas?.value?.des ?? []);
      if (present.size > 0) {
        const referenced = new Set<string>();
        for (const n of rawIntentNets) for (const p of n.pins ?? []) referenced.add(String(p).split('.')[0]!);
        const missing = [...referenced].filter((d) => d && !present.has(d));
        if (missing.length > 0) {
          intentStale = `intent 里引用的 ${missing.join('/')} 已不在图面上（图被改过），本次退回几何读取`;
        }
      }
    }
    const intentNets = intentStale ? [] : rawIntentNets;
    // **必须在调 eda_remove 之前就把「其他成员」抓下来。**
    //
    // 踩过的坑：eda_remove 会同步更新 intent（把被删器件的引脚摘掉），
    // 而 eda_replace 是「先删旧再重连」——等重连时再去读 intent，
    // 该网络的其他成员已经被摘掉了，只剩新器件自己那两个脚。
    // 实测结果：VBUS_5V 只剩 C1.1，U1.1/U1.3 被断在一边（电路坏了）。
    const intentOthers = new Map<string, string[]>();
    for (const net of intentNets) {
      if (!net.name) continue;
      intentOthers.set(
        net.name,
        (net.pins ?? []).map(String).filter((r) => !r.startsWith(`${designator}.`)),
      );
    }

    for (const net of intentNets) {
      if (!net.name) continue;
      for (const ref of net.pins ?? []) {
        const [rd, pinNo] = String(ref).split('.');
        if (rd === designator && pinNo) oldNetmap.set(pinNo, net.name);
      }
    }
    const netmapSource = intentStale
      ? 'geometry(intent 过时)'
      : oldNetmap.size > 0
        ? 'intent'
        : 'geometry';

    // 第二优先：几何提取（intent 没有时兜底，比如用户手工改过的图）
    if (oldNetmap.size === 0) {
      try {
        const { extractNetlist } = await import('../lceda/extract.ts');
        const nl = await extractNetlist({
          sessionId: st.sessionId,
          projectId: st.projectId ?? '',
          schematicName: st.schematicName ?? '',
          pageName: st.pageName ?? '',
          pageUuid: st.pageUuid,
          cliPath: cli,
        });
        for (const net of nl.nets) {
          if (!net.name || net.name.startsWith('N$') || net.name.startsWith('AUTO_')) continue;
          for (const pin of net.pins) {
            if (pin.refdes === designator) oldNetmap.set(String(pin.pinNumber), net.name);
          }
        }
      } catch {
        /* 读不到就退化为"不自动重连"，后面会明确告知 */
      }
    }

    const pos = await invoke<{ x?: number; y?: number; ok: boolean }>(st.sessionId, `
      const pageUuid = ${JSON.stringify(st.pageUuid ?? '')};
      if (pageUuid) {
        await eda.dmt_EditorControl.openDocument(pageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
      }
      const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
      const c = comps.find(x => (x.designator || '') === ${JSON.stringify(designator)});
      return c ? { ok: true, x: c.x, y: c.y } : { ok: false };
    `, { cliPath: cli, timeoutMs: 90_000 });

    if (!pos.value?.ok) {
      return {
        ok: false,
        error: { code: 'COMPONENT_NOT_FOUND', message: `找不到位号 ${designator}` },
      };
    }

    // **先确认新器件真的能取到，再删旧的。**
    //
    // 踩过的严重问题：直接「删旧 → 放新」，新器件取不到时（比如 C1525 不在官方综合库）
    // 旧器件已经删掉了 —— 用户凭空丢了一个器件，而且报错只说"放置失败"。
    // 顺序必须是：验证 → 删 → 放。
    const { findDeviceByLcsc } = await import('../lceda/workflow.ts');
    const probe = await findDeviceByLcsc({ sessionId: st.sessionId, cliPath: cli }, newLcsc).catch(() => null);
    if (!probe) {
      return {
        ok: false,
        error: {
          code: 'NEW_PART_NOT_FOUND',
          message: `取不到器件 ${newLcsc}（官方综合库没有这个 C 码）`,
          fixHint: (() => {
            // 区分两种"取不到"，给完全不同的建议，避免 Agent 白试
            const inLocal = (() => {
              try {
                return readLocalPart(newLcsc) !== null;
              } catch {
                return false;
              }
            })();

            // **自动带上同规格替代件**：大多数情况 Agent 自己能换成"另一个厂的 100nF 0402"，
            // 不该停下来问人。这里直接查好候选塞进 fixHint，省掉一次工具往返。
            const subs = (() => {
              try {
                return findSubstitutes(newLcsc);
              } catch {
                return null;
              }
            })();
            const alt =
              subs && subs.candidates.length > 0
                ? `\n可直接换用：${subs.candidates
                    .slice(0, 3)
                    .map((c) => `${c.lcsc}(${c.package}/${c.spec ?? '同规格'}/库存${c.stock})`)
                    .join('、')}` +
                  `（匹配策略：${subs.strategy}）` +
                  (subs.warnings.length ? `\n注意：${subs.warnings.join('；')}` : '')
                : '\n没有找到同规格替代件，需要 eda_search 按参数搜，或换设计方案。';

            return inLocal
              ? `**没有删除任何东西**。${newLcsc} 在**本地库**里有，但 A 路径（驱动编辑器）只能放官方综合库的器件——` +
                '编辑器的 replace 要求目标器件已在某个库中，本地库的 .part.eprj3 它不认识。' +
                alt +
                '\n如果必须用这个料，改用 `wish build`（B 路径直接生成工程文件，能用全部本地库器件）'
              : `**没有删除任何东西**。官方综合库和本地库都没有 ${newLcsc}。` + alt;
          })(),
        },
      };
    }

    // 删旧
    const del = await edaRemove({ designators: [designator], cleanWires: true }, ctx);
    if (!del.ok) return del;

    // 放新（复用同一坐标与位号）
    const { edaPlace } = await import('./eda.ts');
    const add = await edaPlace(
      {
        lcsc: newLcsc,
        x: pos.value.x!,
        y: pos.value.y!,
        designator,
      },
      ctx,
    );

    if (!add.ok) {
      return {
        ok: false,
        error: {
          code: 'REPLACE_PLACE_FAILED',
          message: `旧器件已删除，但新器件放置失败：${add.error.message}`,
          fixHint: `手动 eda_place(${newLcsc}) 补回，或回滚快照`,
        },
      };
    }

    // **按引脚号把新器件接回原来的网络**（增量修改的核心）。
    //
    // 旧器件 U1 的 1 脚在 VBUS_5V、2 脚在 GND……
    // 新器件 1 脚也接 VBUS_5V、2 脚也接 GND。这样换料不会丢掉任何已有连接，
    // 其他器件和其他网络完全不受影响。
    const reconnected: Array<{ net: string; pin: string }> = [];
    const reconnectFailed: Array<{ net: string; reason: string }> = [];
    if (oldNetmap.size > 0) {
      const { edaWiring } = await import('./eda.ts');

      // 新器件实际有哪些引脚号（这个必须问编辑器，不能靠猜）
      const { getPinGeometry } = await import('../lceda/workflow.ts');
      const newPins = await getPinGeometry(
        {
          sessionId: st.sessionId,
          projectId: st.projectId ?? '',
          schematicName: st.schematicName ?? '',
          pageName: st.pageName ?? '',
          cliPath: cli,
        },
        (add.data as { componentId?: string })?.componentId ?? '',
      ).catch(() => []);
      const newPinNumbers = new Set(
        newPins.map((x) => String((x as { pinNumber?: string; number?: string }).pinNumber ?? (x as { number?: string }).number ?? '')),
      );

      // 按「旧引脚号 → 网络」构造重连请求：同一网络的引脚合并成一条
      const byNet = new Map<string, string[]>();
      for (const [pinNo, netName] of oldNetmap) {
        if (newPinNumbers.size > 0 && !newPinNumbers.has(pinNo)) {
          reconnectFailed.push({ net: netName, reason: `新器件没有 ${pinNo} 号引脚` });
          continue;
        }
        const arr = byNet.get(netName) ?? [];
        arr.push(`${designator}.${pinNo}`);
        byNet.set(netName, arr);
      }

      // **其他引脚用删除前抓的快照**（intentOthers），不能重读 intent：
      // eda_remove 已经把被删器件相关的网络清空了。

      const netsToWire: Array<{ name: string; pins: string[] }> = [];
      for (const [netName, minePins] of byNet) {
        const others = intentOthers.get(netName) ?? [];
        if (others.length === 0) {
          // 该网络只有被换的那个器件 → 换了之后自然没有别的引脚可连，
          // 这不是失败，只是这个网络暂时孤立
          reconnectFailed.push({ net: netName, reason: '该网络除被换器件外没有其他引脚' });
          continue;
        }
        netsToWire.push({ name: netName, pins: [...minePins, ...others] });
      }
      if (netsToWire.length > 0) {
        const w = await edaWiring({ nets: netsToWire }, ctx);
        if (w.ok) {
          for (const n of netsToWire) for (const p of n.pins) if (p.startsWith(`${designator}.`)) reconnected.push({ net: n.name, pin: p });
        } else {
          for (const n of netsToWire) reconnectFailed.push({ net: n.name, reason: w.error?.message ?? '连线失败' });
        }
      }
    }

    const hint =
      reconnected.length > 0
        ? `已自动把新器件接回原网络（${reconnected.length} 个引脚），其他器件与网络未改动`
        : reconnectFailed.length > 0
          ? '自动重连失败，需要手动 eda_wiring 补该器件的网络'
          : '该器件原本没有具名网络连接，无需重连';

    return {
      ok: true,
      data: {
        designator,
        newLcsc,
        oldRemoved: true,
        newPlaced: (add.data as { designator?: string; pins?: unknown[] })?.designator,
        placementEvidence: add.data,
        pinCount: ((add.data as { pins?: unknown[] })?.pins ?? []).length,
        position: { x: pos.value.x, y: pos.value.y },
        /** 自动接回的网络（增量修改的关键证据） */
        reconnected,
        /** 接不回的及原因 */
        reconnectFailed,
        /** 旧器件的网络映射是从哪读来的：intent（自己声明，可靠）或 geometry（从图面猜） */
        netmapSource,
        ...(intentStale ? { intentWarning: intentStale } : {}),
        hint,
      },
    };
  } catch (err) {
    return toolFailure(err, 'EDA_REPLACE_FAILED');
  }
}