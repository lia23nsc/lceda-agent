/**
 * 铺铜的编辑器端脚本（纯 JS，在嘉立创EDA里执行）。
 *
 * 参数全部从 __CLI__.args 读取，不再用模板字符串插值：
 *   { nets: string[], layers: number[], inset: number, replace: boolean, rebuild: boolean }
 *
 * 为什么单独放一个文件：以前这段脚本写在 invoke 的模板字符串里，
 * 参数靠 ${JSON.stringify(...)} 注入。反引号、反斜杠都会被模板转义破坏，
 * 实测出过 "Invalid regular expression"、"Unexpected token '?'" 等错误，
 * 而外层只能看到一句「失败」，很难定位。
 * 现在脚本没有任何插值，可以直接做语法检查，也可以单独阅读。
 */
import { TWO_LAYER_GUARD_JS } from '../pcb-layers.ts';

export const POUR_JS = `
const A = __CLI__.args;
const nets = A.nets;
const layers = A.layers;
const inset = A.inset;
const replace = A.replace;
const rebuild = A.rebuild;

const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
if (!pcbs || pcbs.length === 0) return { ok: false, err: '没有 PCB 文档' };
await eda.dmt_EditorControl.openDocument(pcbs[0].uuid);
const ready = await eda.dmt_EditorControl.waitForDocumentReady(pcbs[0].uuid, 20000);
if (!ready) return { ok: false, err: 'PCB 未就绪' };
${TWO_LAYER_GUARD_JS}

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

// 5) 重建填充几何
if (rebuild) {
  try { await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); } catch (e) {}
}
await new Promise(r => setTimeout(r, 800));

const pours = (await eda.pcb_PrimitivePour.getAll().catch(() => [])) || [];
return {
  ok: true,
  region: box,
  pours: pours.map(p => ({ net: String(p.net || ''), layer: Number(p.layer || 0) })),
  skipped,
  created,
  removed,
};
`;
