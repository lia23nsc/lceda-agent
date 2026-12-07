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
    saveEdaState(ctx, { placed });

    const warnings: string[] = [];
    if ((v.notFound ?? []).length > 0) warnings.push(`未找到：${(v.notFound ?? []).join(', ')}`);
    if ((v.removedWires ?? 0) === 0 && cleanWires) {
      warnings.push('没有删到导线——可能这些器件本来就没连线，或导线端点与引脚坐标有偏差');
    }

    return {
      ok: true,
      data: {
        removedComponents: [...new Set(v.removed ?? [])],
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
    return { ok: false, error: { code: 'EDA_REMOVE_FAILED', message: (err as Error).message } };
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

    return {
      ok: true,
      data: {
        designator,
        newLcsc,
        oldRemoved: true,
        newPlaced: (add.data as { designator?: string; pins?: unknown[] })?.designator,
        pinCount: ((add.data as { pins?: unknown[] })?.pins ?? []).length,
        position: { x: pos.value.x, y: pos.value.y },
        hint: '器件已替换，但原连线被清理——需要重新 eda_wiring 连这个器件的网络',
      },
    };
  } catch (err) {
    return { ok: false, error: { code: 'EDA_REPLACE_FAILED', message: (err as Error).message } };
  }
}