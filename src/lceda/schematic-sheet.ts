import type { Box } from './body-collision.ts';
import { invoke } from './cli.ts';
import { pageGuard, wirePoints, type LcedaContext } from './workflow.ts';

type SheetContext = Pick<LcedaContext,'sessionId'|'projectId'|'pageUuid'|'cliPath'>;
export type SheetIntent = {area:Box; partCount:number; expectedLabels:string[]; expectedRoutes:string[]};

type Snapshot = {
  frame: Box; parts?: Box | null; wires?: Box | null; text?: Box | null;
  partCount: number; wireCount: number; textCount: number; labels: string[];
  paths?: {net:string;line:unknown}[];
};

// Wire IDs, list order and traversal direction can all change after saving.
export function routeKey(net:string, points:{x:number;y:number}[]) {
  if (points.length!==2 && points.length!==3) throw Error('无法核实导线路径 '+net);
  const first=points[0], last=points.at(-1)!;
  const coords=points.map(p=>[p.x,p.y]);
  if (first.x>last.x || (first.x===last.x && first.y>last.y)) coords.reverse();
  return JSON.stringify([net,...coords]);
}

function valid(box: unknown): box is Box {
  if (!box || typeof box !== 'object') return false;
  const {minX, maxX, minY, maxY} = box as Box;
  return [minX,maxX,minY,maxY].every(Number.isFinite) && minX <= maxX && minY <= maxY;
}

// The SDK exposes the drawing bounds, not the title block. Reserve the bottom strip.
export function sheetArea(frame: unknown): Box {
  if (!valid(frame) || frame.maxX-frame.minX <= 70 || frame.maxY-frame.minY <= 155)
    throw Error('图框边界缺失或无可用区域，请确认图纸模板');
  return {minX:frame.minX+35, maxX:frame.maxX-35, minY:frame.minY+120, maxY:frame.maxY-35};
}

export function auditSheet(snapshot: Snapshot, area: Box, count: number, expectedLabels: string[], expectedRoutes?: string[]) {
  const actual = sheetArea(snapshot.frame);
  if (!valid(area) || (Object.keys(actual) as (keyof Box)[]).some(k => actual[k] !== area[k]))
    throw Error('图框已变化，请重新排版');
  if (snapshot.partCount !== count || count < 1) throw Error('图页器件数量与规划不符');
  function check(box: unknown, name: string) {
    if (!valid(box) || box.minX < area.minX || box.maxX > area.maxX || box.minY < area.minY || box.maxY > area.maxY)
      throw Error(name+'边界未知或超出图框可用区，请人工复核');
  }
  check(snapshot.parts, '器件');
  if (expectedLabels.length && !(snapshot.wireCount > 0 && snapshot.textCount > 0)) throw Error('未能回读导线或可见文字');
  const remaining = new Map<string, number>();
  for (const net of Array.isArray(snapshot.labels) ? snapshot.labels : []) {
    remaining.set(net, (remaining.get(net) ?? 0) + 1);
  }
  for (const net of expectedLabels) {
    const available = remaining.get(net);
    if (!available) throw Error('未能回读可见网标 '+net);
    remaining.set(net, available - 1);
  }
  if (snapshot.wireCount) check(snapshot.wires, '导线');
  if (snapshot.textCount) check(snapshot.text, '可见文字');
  if (expectedRoutes) {
    const routes = snapshot.paths?.map(w => routeKey(w.net,wirePoints(w.line))).sort();
    if (!routes || routes.length !== expectedRoutes.length || snapshot.wireCount !== routes.length ||
        [...expectedRoutes].sort().some((route,i) => route !== routes[i])) throw Error('导线数量或路径与规划不符');
  }
}

// Read only the selected page. Never include the frame's own title text in the design bounds.
export function sheetProbe(projectId: string, pageUuid: string, contents: boolean) {
  return `
    ${pageGuard({projectId,pageUuid})}
    await guard();
    if ((await eda.sch_Document.waitForAllDocsConsistent())?.ok !== true) throw Error('图纸同步未完成');
    await guard();
    const id = item => item.getState_PrimitiveId?.() ?? item.primitiveId;
    const frames = await eda.sch_PrimitiveComponent.getAll('sheet');
    if (frames.length !== 1 || !id(frames[0])) throw Error('需要唯一图框');
    const bounds = async items => {
      if (!items.length) return null;
      const ids = items.map(id);
      if (ids.some(x=>!x)) throw Error('图元身份缺失');
      return eda.sch_Primitive.getPrimitivesBBox(ids);
    };
    const frame = await bounds(frames);
    const result = {frame};
    if (${contents}) {
      const parts = await eda.sch_PrimitiveComponent.getAll('part');
      const wires = await eda.sch_PrimitiveWire.getAll();
      const wireNets = new Map(wires.map(w => [id(w),
        String((typeof w.net === 'string' && w.net) || w.getState_Net?.() || '').trim()]));
      result.paths = wires.map(w => ({net:wireNets.get(id(w)),line:w.line}));
      const parent = a => a.getState_ParentPrimitiveId?.() ?? a.parentPrimitiveId;
      const visible = a => (a.getState_ValueVisible?.() ?? a.valueVisible) === true;
      const text = (await eda.sch_PrimitiveAttribute.getAll()).filter(a =>
        (visible(a) || (a.getState_KeyVisible?.() ?? a.keyVisible)) && parent(a) !== id(frames[0]));
      const labels = [];
      for (const a of text) {
        const wire = parent(a), net = wireNets.get(wire);
        if (!net || !visible(a) || String(a.getState_Value?.() ?? a.value ?? '').trim() !== net) continue;
        labels.push(net);
        wireNets.delete(wire); // A duplicate attribute cannot stand in for another branch.
      }
      Object.assign(result, {parts:await bounds(parts), wires:await bounds(wires), text:await bounds(text),
        partCount:parts.length, wireCount:wires.length, textCount:text.length, labels});
    }
    await guard();
    return result;
  `;
}

export async function readSheet(ctx: SheetContext, contents: boolean) {
  if (!ctx.pageUuid || !ctx.projectId) throw Error('缺少工程或图页身份');
  const result = await invoke<Snapshot>(ctx.sessionId, sheetProbe(ctx.projectId, ctx.pageUuid, contents),
    {cliPath:ctx.cliPath, retries:0});
  if (!result.ok || !result.value) throw Error('无法读取目标图页的图框或图元边界，请确认当前工程和原理图页');
  return result.value;
}

// Use the original plan even when the editor assigns new IDs after reopening.
export async function verifySheet(ctx: SheetContext, plan: SheetIntent | undefined) {
  if (!plan || !Array.isArray(plan.expectedLabels) || !plan.expectedLabels.length ||
      !Array.isArray(plan.expectedRoutes) || !plan.expectedRoutes.length)
    throw Error('缺少原始图页规划，无法核对导线和网标');
  const snapshot = await readSheet(ctx, true);
  auditSheet(snapshot, plan.area, plan.partCount, plan.expectedLabels, plan.expectedRoutes);
  return snapshot;
}
