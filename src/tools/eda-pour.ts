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
import { toPolygonSource } from './eda-outline.ts';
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
    const layers = (input.layers?.length ? input.layers : [1]).map(Number).filter((n) => Number.isFinite(n));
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
    }>(st.sessionId, `
      const nets = ${JSON.stringify(nets)};
      const layers = ${JSON.stringify(layers)};
      const inset = ${inset};
      const replace = ${replace};

      const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
      if (!pcbs || pcbs.length === 0) return { ok: false, err: '没有 PCB 文档' };
      await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(pcbs[0].uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪' };

      // 1) 板框 bbox（没有板框就用焊盘范围外扩）
      const pls = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
      const ob = pls.find(x => Number(x.layer) === 11);
      let box = null;
      if (ob) {
        let src = [];
        try { src = ob.polygon && ob.polygon.getSource ? ob.polygon.getSource() : []; } catch (e) {}
        const nums = [];
        for (let i = 0; i < src.length; i++) if (typeof src[i] === 'number' && isFinite(src[i])) nums.push(src[i]);
        if (nums.length >= 6) {
          const xs = [], ys = [];
          for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
          box = { minX: Math.min.apply(null, xs), maxX: Math.max.apply(null, xs),
                  minY: Math.min.apply(null, ys), maxY: Math.max.apply(null, ys) };
        }
      }
      if (!box) {
        const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        if (pads.length === 0) return { ok: false, err: '既没有板框也没有焊盘，无法确定铺铜范围' };
        const px = pads.map(p => Number(p.x)), py = pads.map(p => Number(p.y));
        box = { minX: Math.min.apply(null, px) - 100, maxX: Math.max.apply(null, px) + 100,
                minY: Math.min.apply(null, py) - 100, maxY: Math.max.apply(null, py) + 100 };
      }

      const rx0 = box.minX + inset, ry0 = box.minY + inset;
      const rx1 = box.maxX - inset, ry1 = box.maxY - inset;
      if (!(rx1 > rx0 && ry1 > ry0)) {
        return { ok: false, err: '内缩 ' + inset + 'mil 后区域为空，板框太小' };
      }

      // 2) 造内缩矩形 polygon（格式：起点 + 单个 'L' + 坐标对 + 闭合）
      const srcArr = [rx0, ry0, 'L', rx1, ry0, rx1, ry1, rx0, ry1, rx0, ry0];
      let poly = null;
      try { poly = await eda.pcb_MathPolygon.createPolygon(srcArr); } catch (e) {}
      if (!poly) {
        return { ok: false, err: 'createPolygon 返回 undefined（坐标格式必须是 [x0,y0,"L",x1,y1,...]）' };
      }

      // 3) 先清掉同网络同层的旧铺铜（保证可重复调用）
      const skipped = [];
      let removed = 0;
      if (replace) {
        const existing = (await eda.pcb_PrimitivePour.getAll().catch(() => [])) || [];
        const toDelete = [];
        for (let i = 0; i < existing.length; i++) {
          const e = existing[i];
          const eNet = String(e.net || '');
          const eLayer = Number(e.layer || 0);
          if (nets.indexOf(eNet) >= 0 && layers.indexOf(eLayer) >= 0) toDelete.push(e.primitiveId);
        }
        if (toDelete.length > 0) {
          try { await eda.pcb_PrimitivePour.delete(toDelete); removed = toDelete.length; } catch (e) {}
        }
      }

      // 4) 逐层逐网络铺铜
      let created = 0;
      for (let li = 0; li < layers.length; li++) {
        const layer = layers[li];
        for (let ni = 0; ni < nets.length; ni++) {
          const net = nets[ni];
          try {
            const p = await eda.pcb_PrimitivePour.create(net, layer, poly, undefined, true,
              net + '_L' + layer, 0);
            if (p) created++;
            else skipped.push(net + '@层' + layer + '：create 返回 undefined');
          } catch (e) {
            skipped.push(net + '@层' + layer + '：' + String(e && e.message ? e.message : e).slice(0, 80));
          }
        }
      }

      // 4) 重建填充几何
      if (${rebuild}) {
        try { await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); } catch (e) {}
      }
      await new Promise(r => setTimeout(r, 800));

      const pours = (await eda.pcb_PrimitivePour.getAll().catch(() => [])) || [];
      return {
        ok: true,
        region: { minX: rx0, minY: ry0, maxX: rx1, maxY: ry1 },
        created, removed,
        skipped,
        pours: pours.map(p => ({ net: String(p.net || ''), layer: Number(p.layer || 0) })),
      };
    `, { cliPath: cli, timeoutMs: 240_000 });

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