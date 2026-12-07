/**
 * PCB 丝印：给器件标位号、加板名标题。
 *
 * 为什么必需：没有丝印的板**没法装配**——贴片时不知道该把哪个料放到哪个位置，
 * 极性器件（二极管、电解电容、IC）也分不清方向。
 * 实测从原理图同步过来的 PCB **丝印层是空的**（`pcb_PrimitiveString.getAll()` 返回 0 条），
 * 所以这一步必须显式做。
 *
 * 层：`TOP_SILKSCREEN = 3`，`BOTTOM_SILKSCREEN = 4`。
 *
 * 放置策略：
 *  · 位号放在器件焊盘包围盒**上方**（不压焊盘、不在焊盘之间）
 *  · 用 `alignMode = CENTER_BOTTOM(6)`，让文字以「底边居中」为锚点，
 *    这样 y 给包围盒上沿就能自动避开器件本体
 *  · 位号已存在就跳过（可重复调用）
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

export type SilkItem = { text: string; x: number; y: number; layer: number };
export type SilkResult = {
  /** 位号丝印数 */
  designators: number;
  /** 标题文本数 */
  titles: number;
  /** 跳过的（已存在） */
  skipped: number;
  /** 全部丝印条目（回读） */
  items: SilkItem[];
  warnings: string[];
};

/**
 * 生成丝印。
 *
 * @param input.layer     丝印层，默认 3（顶层）
 * @param input.fontSize  字号（mil），默认 40
 * @param input.title     板名/版本等标题文本，默认空
 * @param input.titleAt   标题位置，默认放板框左下角内侧
 * @param input.gap       位号离器件包围盒的距离（mil），默认 25
 */
export async function edaPcbSilkscreen(
  input: { layer?: number; fontSize?: number; title?: string; gap?: number; mirror?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const layer = Number(input.layer ?? 3);
    const fontSize = Math.max(10, Number(input.fontSize ?? 40));
    const gap = Math.max(5, Number(input.gap ?? 25));
    const title = (input.title ?? '').trim();
    const mirror = input.mirror === true || layer === 4;
    const cli = cliPath();

    const r = await invoke<{
      ok: boolean;
      err?: string;
      designators?: number;
      titles?: number;
      skipped?: number;
      items?: SilkItem[];
    }>(st.sessionId, `
      const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
      if (!pcbs || pcbs.length === 0) return { ok: false, err: '没有 PCB 文档' };
      await eda.dmt_EditorControl.openDocument(pcbs[pcbs.length - 1].uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(pcbs[pcbs.length - 1].uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪' };

      const LAYER = ${layer};
      const FONT = ${fontSize};
      const GAP = ${gap};
      // CENTER_BOTTOM = 6：以文字底边中点为锚点
      const ALIGN = 6;

      // 已有丝印文本（用于幂等）
      const existing = (await eda.pcb_PrimitiveString.getAll().catch(() => [])) || [];
      const existingText = {};
      for (let i = 0; i < existing.length; i++) {
        if (Number(existing[i].layer) !== LAYER) continue;
        existingText[String(existing[i].text || '').trim()] = true;
      }

      const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
      const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];

      // 每个器件的焊盘包围盒（用来把位号放到器件上方）
      const boxOf = function (comp) {
        const cid = String(comp.primitiveId || '');
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0;
        for (let i = 0; i < pads.length; i++) {
          const p = pads[i];
          if (String(p.primitiveId || '').indexOf(cid) !== 0) continue;
          const pad = p.pad;
          const w = Array.isArray(pad) && pad.length >= 3 ? Number(pad[1]) || 0 : 0;
          const h = Array.isArray(pad) && pad.length >= 3 ? Number(pad[2]) || 0 : 0;
          const px = Number(p.x), py = Number(p.y);
          minX = Math.min(minX, px - w / 2); maxX = Math.max(maxX, px + w / 2);
          minY = Math.min(minY, py - h / 2); maxY = Math.max(maxY, py + h / 2);
          n++;
        }
        return n > 0 ? { minX, minY, maxX, maxY } : { minX: Number(comp.x) - 30, maxX: Number(comp.x) + 30,
                                                        minY: Number(comp.y) - 30, maxY: Number(comp.y) + 30 };
      };

      let designators = 0, skipped = 0;
      for (let i = 0; i < comps.length; i++) {
        const c = comps[i];
        const des = String(c.designator || '').trim();
        if (!des) continue;
        if (existingText[des]) { skipped++; continue; }
        const b = boxOf(c);
        const cx = (b.minX + b.maxX) / 2;
        const ty = b.maxY + GAP;   // 包围盒上沿再往上 GAP
        try {
          const s = await eda.pcb_PrimitiveString.create(
            LAYER, cx, ty, des, 'Arial', FONT, Math.max(2, Math.round(FONT / 7)), ALIGN, 0,
            false, 0, ${mirror}, false
          );
          if (s) designators++;
        } catch (e) {}
      }

      // 标题：放板框左下角内侧
      let titles = 0;
      const titleText = ${JSON.stringify(title)};
      if (titleText && !existingText[titleText]) {
        const pls = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
        const ob = pls.find(x => Number(x.layer) === 11);
        let tx = 100, ty = -100;
        if (ob) {
          let src = [];
          try { src = ob.polygon && ob.polygon.getSource ? ob.polygon.getSource() : []; } catch (e) {}
          const nums = [];
          for (let i = 0; i < src.length; i++) if (typeof src[i] === 'number' && isFinite(src[i])) nums.push(src[i]);
          if (nums.length >= 6) {
            const xs = [], ys = [];
            for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
            tx = Math.min.apply(null, xs) + GAP * 2;
            ty = Math.min.apply(null, ys) + GAP * 2;
          }
        }
        try {
          // LEFT_BOTTOM = 3：以左下角为锚点，往板内放
          const s = await eda.pcb_PrimitiveString.create(
            LAYER, tx, ty, titleText, 'Arial', FONT, Math.max(2, Math.round(FONT / 7)), 3, 0,
            false, 0, ${mirror}, false
          );
          if (s) titles++;
        } catch (e) {}
      }

      await new Promise(r => setTimeout(r, 500));
      const after = (await eda.pcb_PrimitiveString.getAll().catch(() => [])) || [];
      return {
        ok: true, designators, titles, skipped,
        items: after.filter(s => Number(s.layer) === LAYER).map(s => ({
          text: String(s.text || ''), x: Number(s.x), y: Number(s.y), layer: Number(s.layer),
        })),
      };
    `, { cliPath: cli, timeoutMs: 240_000 });

    const v = r.value;
    if (!r.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_SILK_FAILED',
          message: v?.err ?? JSON.stringify(r.error).slice(0, 250),
          fixHint: '先确认 PCB 上有元件（eda_pcb_sync）',
        },
      };
    }

    const items = v.items ?? [];
    const warnings: string[] = [];
    if (items.length === 0) warnings.push('丝印层上没有任何文本——创建可能失败');
    if ((v.designators ?? 0) === 0 && (v.skipped ?? 0) === 0) warnings.push('没有可标位号的器件');

    return {
      ok: true,
      data: {
        designators: v.designators ?? 0,
        titles: v.titles ?? 0,
        skipped: v.skipped ?? 0,
        items,
        warnings,
      } satisfies SilkResult,
    };
  } catch (err) {
    return { ok: false, error: { code: 'PCB_SILK_FAILED', message: (err as Error).message } };
  }
}