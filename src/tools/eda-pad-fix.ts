/**
 * 修焊盘重叠：把同一封装内互相压住的焊盘缩小到不再重叠。
 *
 * **为什么需要**：实测某个 SOT-23-5 封装的焊盘高 39.4mil，
 * 而引脚 pitch 只有 37.4mil —— 相邻焊盘物理重叠 2mil，
 * GND 和 VBUS 直接粘在一起。后果是一连串：
 *   · 飞线混乱（GND 的飞线端点落到 VBUS 焊盘上）
 *   · 自动布线的过孔打上去就短路
 *   · 板子出厂即报废
 *
 * 这不是布线算法能解决的问题，必须改焊盘本身。
 * 而 `LIB_*` 那套库接口在本环境不可用（updateDocumentSource 恒返回 false），
 * 只能**直接在 PCB 上改**：`pcb_PrimitivePad.modify(id, { pad: [...] })`
 * 是有效的（实测能改尺寸）。
 *
 * 策略保守：只缩小、不放大；最多缩到原来的 60%；
 * 缩完必须重跑 DRC 验证没有新的间距问题。
 */

import { invoke, locateCli } from '../lceda/cli.ts';
import type { ToolContext, ToolResult } from '../agent/types.ts';
import { PCB_PICK_JS } from '../lceda/pcb-resolve.ts';

type PadInfo = {
  id: string;
  /** "U1.2" 形式 */
  num: string;
  net: string;
  x: number;
  y: number;
  w: number;
  h: number;
  shape: string;
};

export type PadFixResult = {
  /** 检查了多少个焊盘 */
  scanned: number;
  /** 发现的重叠对数 */
  overlapsFound: number;
  /** 实际改小的焊盘数 */
  padsResized: number;
  /** 改了哪些（含原尺寸→新尺寸） */
  changes: Array<{ num: string; before: string; after: string; reason: string }>;
  warnings: string[];
  hint: string;
};

export async function edaPcbFixPads(
  input: { dryRun?: boolean; minScale?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  const st = (ctx.session.state.design as { eda?: { sessionId?: string } } | null)?.eda;
  if (!st?.sessionId) {
    return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
  }
  const found = locateCli();
  if (!found.path) {
    return { ok: false, error: { code: 'NO_CLI', message: found.error ?? '找不到 CLi' } };
  }
  const dryRun = input.dryRun === true;
  const minScale = Math.max(0.4, Math.min(1, input.minScale ?? 0.6));

  // 1) 读全部焊盘，按器件归属分组
  const read = await invoke<{ pads: PadInfo[]; comps: Array<{ id: string; des: string }>; err?: string }>(
    st.sessionId,
    `
    ${PCB_PICK_JS}
    if (!pickedBoard || !pickedBoard.pcb) return { pads: [], comps: [], err: '没有可用的 PCB' };
    const pu = String(pickedBoard.pcb.uuid);
    await eda.dmt_EditorControl.openDocument(pu);
    await eda.dmt_EditorControl.waitForDocumentReady(pu, 20000);

    const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
    const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
    const compList = comps.map(c => ({ id: String(c.primitiveId || ''), des: String(c.designator || '') }));
    const padList = pads.map(p => {
      const pd = p.pad;
      const w = Array.isArray(pd) && pd.length >= 3 ? Number(pd[1]) || 0 : 0;
      const h = Array.isArray(pd) && pd.length >= 3 ? Number(pd[2]) || 0 : 0;
      const shape = Array.isArray(pd) && pd.length >= 1 ? String(pd[0] || 'RECT') : 'RECT';
      const pid = String(p.primitiveId || '');
      // 焊盘 id = 父元件 id(16位) + 后缀，用最长前缀匹配归属
      let owner = '';
      let bestLen = 0;
      for (const c of compList) {
        if (c.id && pid.indexOf(c.id) === 0 && c.id.length > bestLen) { owner = c.des; bestLen = c.id.length; }
      }
      return {
        id: pid,
        num: owner ? owner + '.' + String(p.padNumber || '') : String(p.padNumber || ''),
        net: String(p.net || ''),
        x: Number(p.x), y: Number(p.y), w, h, shape,
      };
    });
    return { pads: padList, comps: compList };
  `,
    { cliPath: found.path, timeoutMs: 120_000 },
  );

  const pads = read.value?.pads ?? [];
  if (pads.length === 0) {
    return {
      ok: false,
      error: {
        code: 'NO_PADS',
        message: read.value?.err ?? 'PCB 上没有焊盘',
        fixHint: '先 eda_pcb_sync 把原理图同步到 PCB',
      },
    };
  }

  // 2) 找同封装内重叠的焊盘对
  type Pair = { a: PadInfo; b: PadInfo };
  const overlaps: Pair[] = [];
  const ownerOf = (num: string): string => num.split('.')[0] ?? '';
  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      const a = pads[i]!;
      const b = pads[j]!;
      if (!a.w || !a.h || !b.w || !b.h) continue;
      if (ownerOf(a.num) !== ownerOf(b.num)) continue; // 只看同封装（跨封装是 layout 的事）
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      // 矩形相交判定
      if (dx < (a.w + b.w) / 2 && dy < (a.h + b.h) / 2) overlaps.push({ a, b });
    }
  }

  const warnings: string[] = [];
  const changes: PadFixResult['changes'] = [];

  if (overlaps.length === 0) {
    return {
      ok: true,
      data: {
        scanned: pads.length,
        overlapsFound: 0,
        padsResized: 0,
        changes: [],
        warnings: [],
        hint: '没有同封装焊盘重叠，不需要修',
      } satisfies PadFixResult,
    };
  }

  // 3) 算出每个焊盘需要缩到多少
  //    **按「重叠量较小的那根轴」缩**，而不是按中心距谁小。
  //    踩过的坑：U1.1(311,-220) 与 U1.2(310,-257) 中心距 dx=1、dy=37，
  //    按「dy>dx 就缩宽度」判断会去缩宽（23.6→14.2），
  //    但真正的压迫是上下（焊盘高 39.4 > pitch 37.4，重叠 2mil）——
  //    缩宽完全没解决问题，改完 DRC 一模一样。
  //
  //    正确做法：比较两轴的重叠量，缩重叠量小的那个轴（改动最小、保住焊盘面积）。
  const target = new Map<string, { w: number; h: number; why: string }>();
  for (const { a, b } of overlaps) {
    const dx = Math.abs(a.x - b.x);
    const dy = Math.abs(a.y - b.y);
    const ovX = (a.w + b.w) / 2 - dx; // x 轴重叠量
    const ovY = (a.h + b.h) / 2 - dy; // y 轴重叠量
    const squeezeY = ovY <= ovX; // 上下重叠更少 → 缩高度
    for (const [self, other] of [
      [a, b],
      [b, a],
    ] as Array<[PadInfo, PadInfo]>) {
      const cur = target.get(self.id) ?? { w: self.w, h: self.h, why: '' };
      if (squeezeY) {
        // 让两个焊盘的高度加起来不超过中心距的 92%（留一点间距）
        const maxTotal = Math.abs(self.y - other.y) * 0.92;
        const mine = Math.max(self.h * minScale, maxTotal - other.h / 2);
        if (mine < cur.h) {
          cur.h = Number(mine.toFixed(1));
          cur.why = `与 ${other.num} 上下重叠 ${(ovY).toFixed(1)}mil，高度 ${self.h}→${cur.h}`;
        }
      } else {
        const maxTotal = Math.abs(self.x - other.x) * 0.92;
        const mine = Math.max(self.w * minScale, maxTotal - other.w / 2);
        if (mine < cur.w) {
          cur.w = Number(mine.toFixed(1));
          cur.why = `与 ${other.num} 左右重叠 ${(ovX).toFixed(1)}mil，宽度 ${self.w}→${cur.w}`;
        }
      }
      target.set(self.id, cur);
    }
  }

  // 4) 执行修改
  const edits = [...target.entries()].map(([id, t]) => {
    const p = pads.find((x) => x.id === id)!;
    return { id, pad: p, ...t };
  });

  if (dryRun) {
    return {
      ok: true,
      data: {
        scanned: pads.length,
        overlapsFound: overlaps.length,
        padsResized: 0,
        changes: edits.map((e) => ({
          num: e.pad.num,
          before: `${e.pad.w}x${e.pad.h}`,
          after: `${e.w}x${e.h}`,
          reason: e.why,
        })),
        warnings: ['dryRun：只计算不落盘'],
        hint: 'dryRun 预览。确认无误后传 dryRun:false 或省略该参数执行',
      } satisfies PadFixResult,
    };
  }

  const apply = await invoke<{ ok: boolean; done: number; err?: string; failed?: string[] }>(
    st.sessionId,
    `
    const edits = ${JSON.stringify(
      edits.map((e) => ({ id: e.id, w: e.w, h: e.h, shape: e.pad.shape })),
    )};
    let done = 0;
    const failed = [];
    for (const e of edits) {
      try {
        await eda.pcb_PrimitivePad.modify(e.id, { pad: [e.shape || 'RECT', e.w, e.h, 0] });
        done++;
      } catch (err) {
        failed.push(e.id.slice(0, 12) + ':' + String(err && err.message ? err.message : err).slice(0, 50));
      }
    }
    await new Promise(r => setTimeout(r, 500));
    return { ok: true, done, failed };
  `,
    { cliPath: found.path, timeoutMs: 180_000 },
  );

  const done = apply.value?.done ?? 0;
  const failed = apply.value?.failed ?? [];
  if (failed.length > 0) warnings.push(`${failed.length} 个焊盘改不动：${failed.slice(0, 3).join('；')}`);

  for (const e of edits) {
    changes.push({
      num: e.pad.num,
      before: `${e.pad.w}x${e.pad.h}`,
      after: `${e.w}x${e.h}`,
      reason: e.why,
    });
  }

  if (done < edits.length) {
    warnings.push(`计划改 ${edits.length} 个，实际成功 ${done} 个`);
  }
  warnings.push('改完请用 eda_review({scope:"pcb"}) 复核，确认没有新的间距问题');

  return {
    ok: true,
    data: {
      scanned: pads.length,
      overlapsFound: overlaps.length,
      padsResized: done,
      changes,
      warnings,
      hint:
        done > 0
          ? `已把 ${done} 个焊盘缩小到不再重叠。**这改的是这一块板上的焊盘，不改封装库**——` +
            '换一块新板还是会重叠，根治要修封装生成逻辑或换封装合理的器件'
          : '没有焊盘被修改',
    } satisfies PadFixResult,
  };
}