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
  /** 本次清掉的旧丝印条数 */
  removedTexts?: number;
  /** 越出板框的丝印（空数组 = 全在板内） */
  outOfBoard?: string[];
  /** 互相重叠的丝印 */
  overlaps?: string[];
  /** 全部丝印条目（回读） */
  items: SilkItem[];
  warnings: string[];
  hint?: string;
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
/**
 * PCB 丝印：位号放到各自器件旁，标题放到板框角上。
 *
 * **默认 replace=true 先清旧丝印**：`eda_project({fresh:true})` 只清原理图页，
 * PCB 上的丝印会留着。实测连着跑两个工程后，丝印层上同时有上个工程的
 * J1/R1/R2 和新的 U1/C1/C2，两个标题还叠在同一坐标 —— 板子上全是错位文字。
 *
 * 生成后做两道校验并把结果显示出来：
 *   · outOfBoard：越出板框（会被印到板外，等于没印）
 *   · overlaps：文字之间重叠（两个位号叠在一起读不出来）
 */
export async function edaPcbSilkscreen(
  input: {
    layer?: number;
    fontSize?: number;
    title?: string;
    gap?: number;
    mirror?: boolean;
    /** 是否先清掉本层已有丝印，默认 true（避免不同工程残留混在一起） */
    replace?: boolean;
  },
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
    // 默认先清旧丝印
    const replace = input.replace !== false;
    const cli = cliPath();

    const r = await invoke<{
      ok: boolean;
      err?: string;
      designators?: number;
      titles?: number;
      skipped?: number;
      items?: SilkItem[];
      removedTexts?: number;
      outOfBoard?: string[];
      overlaps?: string[];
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
      const REPLACE = ${replace};

      // ---- 先清掉旧丝印 ----
      //
      // **必须清**：eda_project({fresh:true}) 只清原理图页，PCB 上的丝印会留着。
      // 实测跑完一个工程再跑另一个，丝印层上同时有 J1/R1/R2（上个工程）
      // 和新的 U1/C1/C2，两个标题还叠在同一坐标上 —— 板子上全是错位文字。
      let removedTexts = 0;
      const existing = (await eda.pcb_PrimitiveString.getAll().catch(() => [])) || [];
      if (REPLACE) {
        const ids = existing.filter(s => Number(s.layer) === LAYER).map(s => s.primitiveId);
        if (ids.length > 0) {
          try { await eda.pcb_PrimitiveString.delete(ids); removedTexts = ids.length; } catch (e) {}
        }
      }
      const existingText = {};
      if (!REPLACE) {
        for (let i = 0; i < existing.length; i++) {
          if (Number(existing[i].layer) !== LAYER) continue;
          existingText[String(existing[i].text || '').trim()] = true;
        }
      }

      // ---- 板框范围（所有丝印必须落在里面，否则印到板外）----
      let bbox = null;
      try {
        const pls = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
        const ob = pls.find(x => Number(x.layer) === 11);
        if (ob) {
          let src = [];
          try { src = ob.polygon && ob.polygon.getSource ? ob.polygon.getSource() : []; } catch (e) {}
          const nums = [];
          for (let i = 0; i < src.length; i++) if (typeof src[i] === 'number' && isFinite(src[i])) nums.push(src[i]);
          if (nums.length >= 6) {
            const xs = [], ys = [];
            for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
            bbox = { minX: Math.min.apply(null, xs), maxX: Math.max.apply(null, xs),
                     minY: Math.min.apply(null, ys), maxY: Math.max.apply(null, ys) };
          }
        }
      } catch (e) {}
      // 文字宽度粗估：字高约等于字号，宽度约为字数 × 字号 × 0.62
      const estWidth = (txt) => String(txt).length * FONT * 0.62;
      const margin = Math.max(2, FONT * 0.15);
      /** 把文字锚点约束到板框内（CENTER_BOTTOM 锚点：x 居中、y 为底边） */
      const clampToBoard = (txt, x, y) => {
        if (!bbox) return { x, y };
        const halfW = estWidth(txt) / 2;
        let nx = x, ny = y;
        if (nx - halfW < bbox.minX + margin) nx = bbox.minX + margin + halfW;
        if (nx + halfW > bbox.maxX - margin) nx = bbox.maxX - margin - halfW;
        if (ny < bbox.minY + margin) ny = bbox.minY + margin;
        if (ny > bbox.maxY - margin) ny = bbox.maxY - margin;
        return { x: nx, y: ny };
      };
      /** 已放置的文字占位，用来避让 */
      const placedSlots = [];
      const collides = (x, y, w) => {
        const h = FONT * 1.2;
        for (let i = 0; i < placedSlots.length; i++) {
          const s = placedSlots[i];
          if (Math.abs(s.y - y) < h && Math.abs(s.x - x) < (s.w + w) / 2 + margin * 2) return true;
        }
        return false;
      };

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
        const cx0 = (b.minX + b.maxX) / 2;
        // 默认放包围盒上沿再往上 GAP；出了板框就往里挪，压到别的文字就往上抬
        let ty = b.maxY + GAP;
        let pos = clampToBoard(des, cx0, ty);
        let guard = 0;
        while (collides(pos.x, pos.y, estWidth(des)) && guard < 8) {
          pos = clampToBoard(des, pos.x, pos.y + FONT * 1.3);
          guard++;
        }
        placedSlots.push({ x: pos.x, y: pos.y, w: estWidth(des) });
        try {
          const s = await eda.pcb_PrimitiveString.create(
            LAYER, pos.x, pos.y, des, 'Arial', FONT, Math.max(2, Math.round(FONT / 7)), ALIGN, 0,
            false, 0, ${mirror}, false
          );
          if (s) designators++;
        } catch (e) {}
      }

      // 标题：放板框左下角内侧
      let titles = 0;
      const titleText = ${JSON.stringify(title)};
      if (titleText && !existingText[titleText]) {
        // 标题放板框左下角内侧，但**必须先避开位号**：
        // 实测两个标题（上个工程的 + 这次的）都落在同一点 (50,-1150)，完全叠死。
        let tx = bbox ? bbox.minX + GAP * 2 : 100;
        let ty = bbox ? bbox.minY + GAP * 2 : -100;
        let tpos = clampToBoard(titleText, tx, ty);
        let tguard = 0;
        while (collides(tpos.x, tpos.y, estWidth(titleText)) && tguard < 10) {
          tpos = clampToBoard(titleText, tpos.x, tpos.y + FONT * 1.3);
          tguard++;
        }
        placedSlots.push({ x: tpos.x, y: tpos.y, w: estWidth(titleText) });
        tx = tpos.x;
        ty = tpos.y;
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
      const mine = after.filter(s => Number(s.layer) === LAYER).map(s => ({
        text: String(s.text || ''), x: Number(s.x), y: Number(s.y), layer: Number(s.layer),
      }));

      // ---- 落到图上之后的实测校验（不能只信自己算的位置）----
      const outOfBoard = [];
      const overlaps = [];
      for (let i = 0; i < mine.length; i++) {
        const a = mine[i];
        if (bbox) {
          const hw = estWidth(a.text) / 2;
          if (a.x - hw < bbox.minX - 1 || a.x + hw > bbox.maxX + 1 ||
              a.y < bbox.minY - 1 || a.y > bbox.maxY + 1) {
            outOfBoard.push(a.text + '@(' + Math.round(a.x) + ',' + Math.round(a.y) + ')');
          }
        }
        for (let j = i + 1; j < mine.length; j++) {
          const b2 = mine[j];
          if (Math.abs(a.y - b2.y) < FONT && Math.abs(a.x - b2.x) < (estWidth(a.text) + estWidth(b2.text)) / 2) {
            overlaps.push(a.text + '/' + b2.text);
          }
        }
      }

      return {
        ok: true, designators, titles, skipped,
        removedTexts,
        outOfBoard,
        overlaps,
        hasBoard: bbox !== null,
        items: mine,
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
    const outOfBoard = v.outOfBoard ?? [];
    const overlaps = v.overlaps ?? [];

    if (items.length === 0) warnings.push('丝印层上没有任何文本——创建可能失败');
    if ((v.designators ?? 0) === 0 && (v.skipped ?? 0) === 0) warnings.push('没有可标位号的器件');
    if (!v.hasBoard) warnings.push('PCB 上没有板框，无法检查丝印是否越界——先 eda_pcb_outline');
    if ((v.removedTexts ?? 0) > 0) warnings.push(`已清掉 ${v.removedTexts} 条旧丝印（避免不同工程残留混在一起）`);
    if (outOfBoard.length > 0) {
      warnings.push(
        `**${outOfBoard.length} 条丝印越出板框**（会印在板外等于没有）：${outOfBoard.join('、')}——加大板框或缩小字号`,
      );
    }
    if (overlaps.length > 0) {
      warnings.push(
        `**${overlaps.length} 处丝印重叠**（两条文字压在一起读不出来）：${overlaps.slice(0, 6).join('、')}` +
          '——拉开器件间距或缩小 fontSize 后重跑（本工具已自动避让，仍重叠说明版太挤）',
      );
    }

    return {
      ok: true,
      data: {
        designators: v.designators ?? 0,
        titles: v.titles ?? 0,
        skipped: v.skipped ?? 0,
        removedTexts: v.removedTexts ?? 0,
        /** 越出板框的丝印（空数组 = 全在板内） */
        outOfBoard,
        /** 互相重叠的丝印（空数组 = 无重叠） */
        overlaps,
        items,
        warnings,
        hint:
          outOfBoard.length === 0 && overlaps.length === 0
            ? '丝印全部落在板框内且无重叠'
            : '⚠ 丝印有问题，见 warnings——不要把这份板当可制造结果',
      } satisfies SilkResult,
    };
  } catch (err) {
    return { ok: false, error: { code: 'PCB_SILK_FAILED', message: (err as Error).message } };
  }
}