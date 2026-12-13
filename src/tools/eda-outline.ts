/**
 * PCB 板框：在层 11 上画闭合外形。
 *
 * **关键：坐标数组的格式很容易搞错。**
 * `pcb_MathPolygon.createPolygon` 要的不是"每段都带 L"，而是
 * **起点坐标 + 一个 'L' + 后续所有坐标对 + 回到起点闭合**：
 *
 * ```js
 * // ✅ 正确（官方 CLI 文档示例）
 * [0, 0, 'L', 1200, 0, 1200, -900, 0, -900, 0, 0]
 * //  起点(0,0)  然后 'L' 表示后续走直线，逐点 (1200,0) (1200,-900) (0,-900) 回到 (0,0)
 *
 * // ❌ 错误（我试过的，全部返回 undefined）
 * ['L', 0, 0, 'L', 1200, 0, ...]        // 每段都带 L
 * [[‘L’,0,0],[‘L’,1200,0], ...]         // 嵌套数组
 * [{x:0,y:0},{x:1200,y:0}, ...]         // 对象数组
 * ```
 *
 * 格式对了之后 `createPolygon` 正常返回 `IPCB_Polygon`，
 * 再交给 `PrimitivePolyline.create('', 11, poly, width, false)` 就落到板框层。
 *
 * 层 11 = BOARD_OUTLINE。**Line 不能放在层 11**（官方强制：
 * `PrimitiveLine.modify({layer:11})` 会静默不生效），只能用 Polyline。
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

/**
 * 把顶点列表转成 createPolygon 要的扁平数组。
 * 输入 `[[0,0],[1200,0],[1200,-900],[0,-900]]` → `[0,0,'L',1200,0,1200,-900,0,-900,0,0]`
 */
export function toPolygonSource(points: Array<[number, number]>): number[] {
  if (points.length < 3) throw new Error('板框至少需要 3 个顶点');
  const [x0, y0] = points[0]!;
  const out: number[] = [x0, y0, 'L' as unknown as number];
  // 跳过起点，依次放其余顶点
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i]!;
    out.push(x, y);
  }
  // 闭合回起点
  out.push(x0, y0);
  return out;
}

/** 矩形四角（顺时针，起点在左下） */
export function rectPoints(w: number, h: number, x0 = 0, y0 = 0): Array<[number, number]> {
  return [
    [x0, y0],
    [x0 + w, y0],
    [x0 + w, y0 - h],
    [x0, y0 - h],
  ];
}

/** 圆角矩形（用 arc 近似成多点折线，够 Gerber 用） */
export function roundedRectPoints(
  w: number,
  h: number,
  r: number,
  x0 = 0,
  y0 = 0,
  seg = 6,
): Array<[number, number]> {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  if (rr <= 0) return rectPoints(w, h, x0, y0);
  const pts: Array<[number, number]> = [];
  // 四个圆心
  const corners: Array<{ cx: number; cy: number; a0: number }> = [
    { cx: x0 + rr, cy: y0 - rr, a0: 180 },      // 左下
    { cx: x0 + w - rr, cy: y0 - rr, a0: 270 },  // 右下
    { cx: x0 + w - rr, cy: y0 - h + rr, a0: 0 },// 右上
    { cx: x0 + rr, cy: y0 - h + rr, a0: 90 },   // 左上
  ];
  for (const c of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = ((c.a0 + (90 * i) / seg) * Math.PI) / 180;
      pts.push([c.cx + rr * Math.cos(a), c.cy + rr * Math.sin(a)]);
    }
  }
  return pts;
}

export type OutlineResult = {
  width: number;
  height: number;
  origin: { x: number; y: number };
  cornerRadius: number;
  /** 落盘后的层 11 图元数（回读确认，不只看 API 返回值） */
  layer11Count: number;
  polylineId: string;
  warnings: string[];
};

/**
 * 画矩形板框（支持圆角）。
 *
 * @param input.width  宽（mil）
 * @param input.height 高（mil）
 * @param input.x/y    左下角坐标，默认 (0, 0)
 * @param input.cornerRadius 圆角半径（mil），默认 0
 */
export async function edaPcbOutline(
  input: { width: number; height: number; x?: number; y?: number; cornerRadius?: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project' } };
    }
    const wIn = Number(input.width);
    const hIn = Number(input.height);
    if (!Number.isFinite(wIn) || !Number.isFinite(hIn) || wIn <= 0 || hIn <= 0) {
      return {
        ok: false,
        error: { code: 'INVALID_SIZE', message: `板框尺寸不合法：${input.width}×${input.height}（要正整数 mil）` },
      };
    }
    const x0 = Number(input.x ?? 0);
    const y0 = Number(input.y ?? 0);
    const r = Number(input.cornerRadius ?? 0);
    const cli0 = cliPath();

    // **板框不能小于器件的实际范围。**
    //
    // 实测 Agent 会在 layout 和 outline 之间死循环：
    //   [27] layout（cluster 会把板框撑到够大）→ EDGE 报错消失
    //   [28] outline（按固定 width/height 重画）→ 把撑开的尺寸改回去 → EDGE 又出现
    //   [29] layout → [30] outline → ...
    // 三轮下来报错一模一样，白烧步数。
    //
    // 根因是 outline 无条件按给定尺寸画，而布局算法有自己的想法。
    // 这里改成「宁可画大不可画小」：先量出所有焊盘的外接范围，
    // 若请求尺寸装不下，就自动扩到刚好包住（并留工艺边距）。
    const bbox = await invoke<{ ok: boolean; minX: number; maxX: number; minY: number; maxY: number }>(
      st.sessionId,
      `const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
       const board = (boards || []).find(b => b.pcb && b.schematic) || (boards || []).find(b => b.pcb);
       if (!board) return { ok: false, minX: 0, maxX: 0, minY: 0, maxY: 0 };
       await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
       await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
       const pads = (await eda.pcb_PrimitivePad.getAll()) || [];
       if (!pads.length) return { ok: false, minX: 0, maxX: 0, minY: 0, maxY: 0 };
       let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
       for (const p of pads) {
         const arr = p.pad || [];
         const pw = Array.isArray(arr) && arr.length >= 3 ? Number(arr[1]) || 0 : 0;
         const ph = Array.isArray(arr) && arr.length >= 3 ? Number(arr[2]) || 0 : 0;
         minX = Math.min(minX, p.x - pw / 2); maxX = Math.max(maxX, p.x + pw / 2);
         minY = Math.min(minY, p.y - ph / 2); maxY = Math.max(maxY, p.y + ph / 2);
       }
       const cover = (x, y, radius) => {
         if (!Number.isFinite(x) || !Number.isFinite(y)) return;
         minX = Math.min(minX, x - radius); maxX = Math.max(maxX, x + radius);
         minY = Math.min(minY, y - radius); maxY = Math.max(maxY, y + radius);
       };
       const lines = await eda.pcb_PrimitiveLine.getAll();
       for (const trace of lines || []) {
         if (Number(trace.layer) !== 1 && Number(trace.layer) !== 2) continue;
         const half = (Number(trace.lineWidth ?? trace.width) || 0) / 2;
         cover(Number(trace.startX), Number(trace.startY), half);
         cover(Number(trace.endX), Number(trace.endY), half);
       }
       return { ok: true, minX, maxX, minY, maxY };`,
      { cliPath: cli0, timeoutMs: 60_000 },
    ).catch(() => null);

    let w = wIn;
    let h = hIn;
    let fx0 = x0;
    let fy0 = y0;
    let expanded: { from: string; to: string } | null = null;
    const bb = bbox?.value;
    if (bb?.ok) {
      const MARGIN = 60; // 工艺边距（mil）：器件离板边留一点，方便铣边和贴片
      // 请托尺寸覆盖的范围（y 向下为负，见 rectPoints）
      const reqMinX = x0;
      const reqMaxX = x0 + w;
      const reqMinY = y0 - h;
      const reqMaxY = y0;
      const needMinX = bb.minX - MARGIN;
      const needMaxX = bb.maxX + MARGIN;
      const needMinY = bb.minY - MARGIN;
      const needMaxY = bb.maxY + MARGIN;
      if (needMinX < reqMinX || needMaxX > reqMaxX || needMinY < reqMinY || needMaxY > reqMaxY) {
        const newMinX = Math.min(reqMinX, needMinX);
        const newMaxX = Math.max(reqMaxX, needMaxX);
        const newMinY = Math.min(reqMinY, needMinY);
        const newMaxY = Math.max(reqMaxY, needMaxY);
        const before = `${Math.round(w)}x${Math.round(h)}`;
        fx0 = Math.round(newMinX);
        fy0 = Math.round(newMaxY);
        w = Math.round(newMaxX - newMinX);
        h = Math.round(newMaxY - newMinY);
        expanded = { from: before, to: `${w}x${h}` };
      }
    }

    const points = r > 0 ? roundedRectPoints(w, h, r, fx0, fy0) : rectPoints(w, h, fx0, fy0);
    const source = toPolygonSource(points);

    const cli = cliPath();
    const out = await invoke<{
      ok: boolean;
      err?: string;
      polySource?: string;
      polylineId?: string;
      layer11?: number;
    }>(st.sessionId, `
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const board = (boards || []).find(b => b.pcb && b.schematic) || (boards || []).find(b => b.pcb);
      if (!board) return { ok: false, err: '没有 PCB 文档' };
      await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
      const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
      if (!ready) return { ok: false, err: 'PCB 未就绪' };

      const src = ${JSON.stringify(source)};

      // **先删旧板框再画新的。**
      // 踩过的坑：这里原来只 create 不 delete，同一个 Board 连画几次板框就叠了好几层。
      // 后果是「板框 bbox」算出来是几个框的并集（实测传 600x600 却读到 1200x800），
      // 布局越界判定、DRC 板边检查全部拿到错误的边界，排查了半天。
      // 板框本来就该只有一套——这是同类问题（增量创建不清理）第 5 次。
      const oldOnes = ((await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [])
        .filter(x => Number(x.layer) === 11);
      const oldIds = oldOnes.map(x => x.primitiveId).filter(Boolean);
      if (oldIds.length > 0) {
        try { await eda.pcb_PrimitivePolyline.delete(oldIds); } catch (e) {}
        await new Promise(r => setTimeout(r, 300));
      }

      let poly = null;
      try { poly = await eda.pcb_MathPolygon.createPolygon(src); }
      catch (e) { return { ok: false, err: 'createPolygon 异常：' + String(e && e.message ? e.message : e).slice(0,150) }; }
      if (!poly) {
        return { ok: false, err: 'createPolygon 返回 undefined（坐标格式必须是 [x0,y0,"L",x1,y1,...]）' };
      }

      const polySource = (() => { try { return JSON.stringify(poly.getSource()); } catch (e) { return ''; } })();

      let pl = null;
      try { pl = await eda.pcb_PrimitivePolyline.create('', 11, poly, 10, false); }
      catch (e) { return { ok: false, err: 'PrimitivePolyline.create 异常：' + String(e && e.message ? e.message : e).slice(0,150) }; }
      if (!pl) return { ok: false, err: 'PrimitivePolyline.create 返回 undefined' };

      await new Promise(r => setTimeout(r, 600));

      // 回读确认：API 说成功不算，要层 11 上真的有图元
      const all = (await eda.pcb_PrimitivePolyline.getAll().catch(() => [])) || [];
      const on11 = all.filter(x => Number(x.layer) === 11).length;

      // **顺手检查：新板框放得下现有焊盘吗。**
      // 踩过的坑：cluster 布局会自动把板框撑到够大，但 Agent 紧跟着又调一次
      // eda_pcb_outline({width:1200,height:800}) 把它改小，于是 8 个焊盘跑到框外，
      // review 报 DRC_BOARD_EDGE——白折腾好几步。
      // 这里只报警不阻止（用户可能真想缩小），但要把该用的尺寸算出来。
      let overflow = 0;
      let needW = 0;
      let needH = 0;
      try {
        const padsNow = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
        let px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
        for (const p of padsNow) {
          const pd = p.pad;
          const pw = Array.isArray(pd) && pd.length >= 3 ? Number(pd[1]) || 0 : 0;
          const ph = Array.isArray(pd) && pd.length >= 3 ? Number(pd[2]) || 0 : 0;
          const x = Number(p.x), y = Number(p.y);
          px0 = Math.min(px0, x - pw / 2); px1 = Math.max(px1, x + pw / 2);
          py0 = Math.min(py0, y - ph / 2); py1 = Math.max(py1, y + ph / 2);
          // 新板框从 (x0,y0) 画到 (x0+w, y0-h)
          if (x - pw / 2 < x0 || x + pw / 2 > x0 + w || y - ph / 2 < y0 - h || y + ph / 2 > y0) overflow++;
        }
        if (overflow > 0) {
          needW = Math.ceil((px1 - Math.min(x0, px0) + 200) / 50) * 50;
          needH = Math.ceil((Math.max(y0, py1) - py0 + 200) / 50) * 50;
        }
      } catch (e) {}

      return {
        ok: true,
        polySource,
        polylineId: String(pl.primitiveId || pl),
        layer11: on11,
        overflow,
        needW,
        needH,
      };
    `, { cliPath: cli, timeoutMs: 150_000 });

    const v = out.value;
    if (!out.ok || !v?.ok) {
      return {
        ok: false,
        error: {
          code: 'PCB_OUTLINE_FAILED',
          message: v?.err ?? JSON.stringify(out.error).slice(0, 250),
          fixHint: '检查坐标格式：必须是 [x0, y0, "L", x1, y1, x2, y2, ..., x0, y0]',
        },
      };
    }

    const warnings: string[] = [];
    if ((v.layer11 ?? 0) === 0) {
      warnings.push('API 返回成功但层 11 上没有图元——板框可能没真正落盘');
    }

    // 板框比器件还小 = 器件跑出框外，Gerber 会被切掉
    const overflow = (v as { overflow?: number }).overflow ?? 0;
    const needW = (v as { needW?: number }).needW ?? 0;
    const needH = (v as { needH?: number }).needH ?? 0;
    if (overflow > 0) {
      warnings.push(
        `**板框放不下现有器件**：${overflow} 个焊盘跑到框外（这块板框是 ${w}x${h}mil）。` +
          (needW > 0 ? `至少要 ${needW}x${needH}mil。` : '') +
          '要么加大板框，要么先 eda_pcb_layout({engine:"cluster"}) 让布局自动撑到合适大小' +
          '——注意 **layout 之后再调 outline 会把它撑开的尺寸改回去**',
      );
    }

    return {
      ok: true,
      data: {
        width: w,
        height: h,
        origin: { x: fx0, y: fy0 },
        cornerRadius: r,
        layer11Count: v.layer11 ?? 0,
        polylineId: v.polylineId ?? '',
        ...(expanded
          ? {
              /** 请求尺寸装不下器件，已自动扩大（宁可画大不可画小） */
              autoExpanded: expanded,
            }
          : {}),
        warnings,
        ...(expanded
          ? {
              hint: `板框从 ${expanded.from} 自动扩到 ${expanded.to}（装得下全部焊盘 + 工艺边距）。不需要再调 outline 反复试尺寸`,
            }
          : {}),
      } satisfies OutlineResult,
    };
  } catch (err) {
    return toolFailure(err, 'PCB_OUTLINE_FAILED');
  }
}