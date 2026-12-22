/**
 * 从编辑器实时提取审查所需的数据结构。
 *
 * 为什么需要这一层：现有检查器（ERC/DRC/DFM）是为 B 路径（解析 eprj3 文本）写的，
 * 而 A 路径的数据活在编辑器内存里。这里把编辑器的图元读出来，组装成检查器认识的形状：
 *  · 原理图 → `Netlist`（给 `runErc`）
 *  · PCB   → `PcbGeometry`（给 `runDrcOnGeometry` / `contextFromGeometry`）
 *
 * 单位注意：
 *  · 原理图坐标是 0.01 inch（`Netlist` 也用它，不用换算）
 *  · PCB 是 **mil**（`PcbGeometry` 用它，不用换算）
 * 两者刚好一致，所以这里不做任何缩放 —— 之前混用单位出过 10 倍错误。
 */

import type { Netlist, Net, PinRef } from '../kernel/netlist/index.ts';
import type { PcbGeometry, GeomPad, GeomLine, GeomBoard, GeomVia } from '../kernel/checker/geometry.ts';
import { invoke, locateCli } from './cli.ts';
import { analyzeLayers, READ_LAYERS_JS, type LayerEvidence, type LayerReadback } from './pcb-layers.ts';
import type { LcedaContext } from './workflow.ts';

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

/** 确保指定文档已打开且就绪（不等待会静默拿到空数据） */
async function activate(ctx: LcedaContext, uuid: string): Promise<boolean> {
  const r = await invoke<boolean>(ctx.sessionId, `
    await eda.dmt_EditorControl.openDocument(${JSON.stringify(uuid)});
    return await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(uuid)}, 20000);
  `, { cliPath: ctx.cliPath ?? cliPath(), timeoutMs: 60_000 }).catch(() => null);
  return r?.value === true;
}

/**
 * 从原理图页读网表。
 *
 * **网络归属以 `intent`（eda_wiring 声明过的）为准**，图上导线只用来核对"是否真的画出来"。
 * 原因（实测）：编辑器会把共线的多段合并成一条 polyline —— 7 段线合并成 1 条 18 点闭合线，
 * `wire.net` 只保留第一条的值。靠 `wire.net` 反推网络会把不同网络串成一个，
 * 进而误报 `ERC_POWER_SHORT`（把整排引脚都算进 GND）。
 *
 * 没有 intent 时退回图论法：只按导线**端点**吸附引脚，并对每条线单独命名避免误并。
 */
export async function extractNetlist(
  ctx: LcedaContext,
  intent?: { nets: Array<{ name: string; pins: string[] }> },
): Promise<Netlist> {
  const cli = ctx.cliPath ?? cliPath();
  await activate(ctx, ctx.pageUuid);

  const raw = await invoke<{
    ok: boolean;
    components: Array<{ id: string; designator: string; x: number; y: number; name: string }>;
    pins: Array<{ compId: string; number: string; name: string; x: number; y: number }>;
    wires: Array<{ net: string; line: number[] }>;
    labels: Array<{ net: string; x: number; y: number }>;
    sheets: number;
  }>(ctx.sessionId, `
    const comps = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
    const out = { ok: true, components: [], pins: [], wires: [], labels: [], sheets: 1 };

    for (const c of comps) {
      const des = c.designator || '';
      if (!des) continue;   // 网络标签/电源符号没有位号，跳过
      out.components.push({ id: String(c.primitiveId), designator: des, x: Number(c.x), y: Number(c.y), name: String(c.name || '') });
      let pins = [];
      try { pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId) || []; } catch (e) {}
      for (const p of pins) {
        out.pins.push({
          compId: String(c.primitiveId),
          number: String(p.pinNumber ?? ''),
          name: String(p.pinName ?? ''),
          x: Number(p.x), y: Number(p.y),
        });
      }
    }

    const wires = (await eda.sch_PrimitiveWire.getAll().catch(() => [])) || [];
    for (const w of wires) {
      out.wires.push({ net: String(w.net || ''), line: (w.line || []).map(Number) });
    }

    const schs = await eda.dmt_Schematic.getAllSchematicsInfo().catch(() => []);
    const mine = (schs || []).find(s => s.uuid === ${JSON.stringify(ctx.schematicUuid ?? '')});
    out.sheets = mine && mine.page ? mine.page.length : 1;
    return out;
  `, { cliPath: cli, timeoutMs: 120_000 });

  const v = raw.value;
  if (!raw.ok || !v?.ok) throw new Error('读取原理图失败');

  // 1) 导线端点集合（用于核对"声明的连接是否真的画出来"）
  const endpoints: Array<[number, number]> = [];
  for (const w of v.wires) {
    const line = w.line ?? [];
    if (line.length < 4) continue;
    endpoints.push([Number(line[0]), Number(line[1])]);
    endpoints.push([Number(line[line.length - 2]), Number(line[line.length - 1])]);
  }
  const covered = (p: { x: number; y: number }): boolean =>
    endpoints.some(([x, y]) => Math.abs(p.x - x) < 0.6 && Math.abs(p.y - y) < 0.6);

  // 引脚查找表
  const pinByRef = new Map<string, (typeof v.pins)[number]>();
  for (const p of v.pins) {
    const comp = v.components.find((c) => c.id === p.compId);
    if (!comp) continue;
    pinByRef.set(`${comp.designator}.${p.number}`, p);
  }

  // ---------- 路线 A：有 intent 时以声明为准 ----------
  if (intent && intent.nets.length > 0) {
    const nets: Net[] = [];
    const warnings: string[] = [];
    const usedPins = new Set<string>();

    for (const declared of intent.nets) {
      const net: Net = { name: declared.name, nameSource: 'label', pins: [] };
      for (const ref of declared.pins ?? []) {
        const p = pinByRef.get(ref);
        if (!p) {
          warnings.push(`声明的 ${ref} 在图上找不到（位号或引脚号不对）`);
          continue;
        }
        const pr = toPinRef(p, v.components);
        net.pins.push(pr);
        usedPins.add(ref);
        if (!covered(p)) {
          warnings.push(`网络 ${declared.name} 的引脚 ${ref} 没有被任何导线连上`);
        }
      }
      if (net.pins.length > 0) nets.push(net);
    }

    // 图上存在但没被任何声明覆盖的引脚 = 悬空
    const allPins: PinRef[] = [];
    for (const [ref, p] of pinByRef) {
      const pr = toPinRef(p, v.components);
      allPins.push(pr);
      if (!usedPins.has(ref) && covered(p)) {
        warnings.push(`引脚 ${ref} 有导线但不在任何声明的网络里`);
      }
    }

    for (const n of nets) {
      if (n.pins.length <= 1) warnings.push(`网络 ${n.name} 只有 ${n.pins.length} 个引脚`);
    }

    return {
      nets,
      allPins,
      warnings,
      stats: {
        sheets: v.sheets ?? 1,
        components: v.components.length,
        wires: v.wires.length,
        segments: v.wires.length,
        labels: v.labels?.length ?? 0,
      },
    };
  }

  // ---------- 路线 B：没有声明时按导线端点推断 ----------
  const netOfPin = new Map<string, string>();
  const autoNets: Net[] = [];
  const byNet = new Map<string, Net>();
  const pinKey = (compId: string, num: string): string => `${compId}.${num}`;

  for (const w of v.wires) {
    const line = w.line ?? [];
    if (line.length < 4) continue;
    // **必须遍历 polyline 的所有顶点，不能只取首尾。**
    //
    // 编辑器会把共线/同组的线段**合并成一条 polyline**：实测 13 段线合并后
    // 只剩 1 条、18 个点。只取首尾两个端点的话，中间挂着的引脚全部丢失，
    // 于是 9 个引脚只认出 2 个、3 个网络只认出 1 个——增量修改根本没法判断网络。
    const ends: Array<[number, number]> = [];
    for (let i = 0; i + 1 < line.length; i += 2) {
      ends.push([Number(line[i]), Number(line[i + 1])]);
    }
    if (ends.length < 2) continue;
    const hitPins = v.pins.filter((p) =>
      ends.some(([x, y]) => Math.abs(p.x - x) < 0.6 && Math.abs(p.y - y) < 0.6),
    );
    if (hitPins.length === 0) continue;

    // **网络名优先级：wire.net → 端点上的网络标签 → 合成名**
    //
    // 原来只认 `w.net`，但编辑器会把共线线段**合并成一条 polyline 并清空 net**
    // （实测 13 段线合并后 `wire.net` 全是空），于是所有网络都变成 AUTO_1/AUTO_2…
    // 而图上明明有 3 个网络标签（VBUS_5V / VCC_3V3 / GND）。
    // 这就导致 A 路径读出来的网表丢名字，增量修改没法判断"哪个网络"。
    let name = w.net || '';
    if (!name) {
      // 标签可能贴在 wire 端点，也可能贴在引脚位置 —— 两处都找
      const cand = [...ends, ...hitPins.map((p) => [p.x, p.y] as [number, number])];
      for (const lb of v.labels ?? []) {
        if (!lb.net) continue;
        if (cand.some(([x, y]) => Math.abs(lb.x - x) < 1.2 && Math.abs(lb.y - y) < 1.2)) {
          name = lb.net;
          break;
        }
      }
    }

    if (name) {
      for (const p of hitPins) {
        if (!netOfPin.has(pinKey(p.compId, p.number))) netOfPin.set(pinKey(p.compId, p.number), name);
      }
    } else {
      const synth = `AUTO_${autoNets.length + 1}`;
      const net: Net = { name: synth, nameSource: 'auto', pins: [] };
      for (const p of hitPins) {
        if (netOfPin.has(pinKey(p.compId, p.number))) continue;
        netOfPin.set(pinKey(p.compId, p.number), synth);
        net.pins.push(toPinRef(p, v.components));
      }
      if (net.pins.length > 0) autoNets.push(net);
    }
  }

  // 2) 汇总成 Net[]
  const allPins: PinRef[] = [];
  for (const p of v.pins) {
    const ref = toPinRef(p, v.components);
    allPins.push(ref);
    const netName = netOfPin.get(pinKey(p.compId, p.number));
    if (!netName) continue;
    let net = byNet.get(netName);
    if (!net) {
      net = { name: netName, nameSource: 'label', pins: [] };
      byNet.set(netName, net);
    }
    net.pins.push(ref);
  }

  const nets = [...byNet.values(), ...autoNets];
  const warnings: string[] = [];
  for (const n of nets) {
    if (n.pins.length <= 1) warnings.push(`网络 ${n.name} 只有 ${n.pins.length} 个引脚`);
  }

  return {
    nets,
    allPins,
    warnings,
    stats: {
      sheets: v.sheets ?? 1,
      components: v.components.length,
      wires: v.wires.length,
      segments: v.wires.length,
      labels: v.labels?.length ?? 0,
    },
  };
}

function toPinRef(
  p: { compId: string; number: string; name: string; x: number; y: number },
  comps: Array<{ id: string; designator: string }>,
): PinRef {
  const comp = comps.find((c) => c.id === p.compId);
  return {
    refdes: comp?.designator ?? '?',
    pinNumber: p.number,
    pinName: p.name,
    pinType: '',
    at: { x: p.x, y: p.y },
    componentId: p.compId,
  };
}

/**
 * 从 PCB 读几何（焊盘 / 走线 / 板框）。
 *
 * 板框取自**板框层（layer 11）**上的线；闭合判定靠首尾点距离。
 * 没有板框时返回 `board: null` —— DRC 会因此跳过板边检查，这一点必须如实上报。
 */
export async function extractPcbGeometry(ctx: LcedaContext, pcbUuid: string): Promise<{
  geometry: PcbGeometry;
  layerCount: number | null;
  layers: LayerEvidence;
  outlineSegments: number;
  /** 诊断用：模板内部各步骤拿到的数量 */
  debug?: { geomRaw: number; compCount: number; matched: number; keys: string[]; docReady?: boolean };
}> {
  const cli = ctx.cliPath ?? cliPath();
  // 注意：打开文档 + 等就绪 + 读取必须放在**同一次 invoke** 里。
  // 拆成两次调用时，文档就绪状态会在两次 invoke 之间丢失（实测 getDocumentReadyState
  // 返回 notLoaded，getAll 全空），而同一个 invoke 内先 waitForDocumentReady 再读就正常。
  const raw = await invoke<{
    ok: boolean;
    pads: GeomPad[];
    lines: GeomLine[];
    vias: Array<GeomVia & { through: boolean }>;
    outline: Array<{ x1: number; y1: number; x2: number; y2: number }>;
    layers: LayerReadback;
  }>(ctx.sessionId, `
    // 必须在同一个 invoke 里先激活再读，否则文档状态丢失、getAll 全空
    await eda.dmt_EditorControl.openDocument(${JSON.stringify(pcbUuid)});
    const docReady = await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(pcbUuid)}, 20000);
    if (!docReady || (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== ${JSON.stringify(pcbUuid)}) return {ok:false};
    const layers = ${READ_LAYERS_JS};

    const pads = [];
    // 焊盘归属的真相（实测）：焊盘 primitiveId = 父元件 id（16 位）+ 3 位后缀，
    // 例如元件 8403296b3894c933、它的焊盘是 8403296b3894c933e14 / e15 / e16。
    // 所以用前缀匹配归属，不要用全等（也不是 pad 自己的独立 id）。
    // 另外 getAllByPrimitiveId(compId) 在文档 notLoaded 时经常返回 0 个，不可靠。
    const allGeom = [];
    try {
      const got = (await eda.pcb_PrimitivePad.getAll()) || [];
      for (let i = 0; i < got.length; i++) allGeom.push(got[i]);
    } catch (e) {}

    // DRC 需要过孔来查「过孔压焊盘」这类短路。
    const vias = [];
    try {
      const got = (await eda.pcb_PrimitiveVia.getAll()) || [];
      for (let i = 0; i < got.length; i++) {
        const v = got[i];
        const hole = Number(v.holeDiameter ?? v.holeSize ?? 0) || 0;
        const dia = Number(v.diameter ?? v.viaDiameter ?? 0) || 0;
        let through = false;
        try {
          const type = v.getState_ViaType?.() ?? v.viaType;
          const rule = v.getState_DesignRuleBlindViaName?.() ?? v.designRuleBlindViaName;
          through = type === 0 && !rule;
        } catch {} // 缺少类型证据仍保留过孔几何
        vias.push({
          netName: String(v.net || ''),
          x: Number(v.x) || 0,
          y: Number(v.y) || 0,
          diameter: dia,
          hole,
          layerId: null,
          through,
        });
      }
    } catch (e) {}

    // pad 数组格式为 [shape, width, height, rotation]
    const sizeW = function (pad) {
      return Array.isArray(pad) && pad.length >= 3 ? Number(pad[1]) || 0 : 0;
    };
    const sizeH = function (pad) {
      return Array.isArray(pad) && pad.length >= 3 ? Number(pad[2]) || 0 : 0;
    };
    const sizeShape = function (pad) {
      return Array.isArray(pad) && pad.length >= 1 ? String(pad[0] || 'RECT').toUpperCase() : 'RECT';
    };

    const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
    const debug = { geomRaw: allGeom.length, compCount: comps.length, matched: 0 };
    for (let ci = 0; ci < comps.length; ci++) {
      const c = comps[ci];
      const cid = String(c.primitiveId || '');
      const des = String(c.designator || '');
      for (let gi = 0; gi < allGeom.length; gi++) {
        const g = allGeom[gi];
        const gid = String(g.primitiveId || '');
        if (cid === '' || gid.indexOf(cid) !== 0) continue;
        const padNum = String(g.padNumber || '');
        pads.push({
          num: des ? des + '.' + padNum : padNum,
          netName: String(g.net || ''),
          layerId: Number(g.layer || 1),
          x: Number(g.x), y: Number(g.y),
          w: sizeW(g.pad), h: sizeH(g.pad),
          shape: sizeShape(g.pad).indexOf('ELLIPSE') >= 0 ? 'ELLIPSE' : 'RECT',
        });
        debug.matched++;
      }
    }

    const lines = [];
    const outline = [];
    try {
      const ls = (await eda.pcb_PrimitiveLine.getAll()) || [];
      for (const l of ls) {
        const layerId = Number(l.layer ?? 0);
        // **字段名很容易搞错**：PCB 的 Line 用 startX/startY/endX/endY，
        // 不是 x1/y1/x2/y2（那是原理图导线和 GeomLine 的命名）。
        // 之前写成 l.x1 ?? 0，结果所有走线坐标都被读成 (0,0)，
        // 全堆在原点 → DRC 报一堆「间距 0.000mm」。
        const sx = Number(l.startX ?? l.x1 ?? 0);
        const sy = Number(l.startY ?? l.y1 ?? 0);
        const ex = Number(l.endX ?? l.x2 ?? 0);
        const ey = Number(l.endY ?? l.y2 ?? 0);
        if (layerId === 11) {
          outline.push({ x1: sx, y1: sy, x2: ex, y2: ey });
        } else {
          lines.push({
            layerId,
            netName: String(l.net ?? ''),
            width: Number(l.lineWidth ?? l.width ?? 0),
            x1: sx, y1: sy, x2: ex, y2: ey,
          });
        }
      }
    } catch (e) {}

    // 板框也可能画在 Polyline 上（板框层 11 只允许 Polyline）
    // 注意字段名：polyline 的路径在 polygon 字段里（不是 line / path），
    // 且它不是数组而是 IPCB_Polygon 对象，要用 getSource() 取出坐标。
    // 之前按 p.line 读，永远拿不到 → 板框画了也报 outlineSegments=0。
    try {
      const pls = (await eda.pcb_PrimitivePolyline.getAll()) || [];
      for (let pi = 0; pi < pls.length; pi++) {
        const p = pls[pi];
        if (Number(p.layer ?? 0) !== 11) continue;

        let src = [];
        try {
          if (p.polygon && typeof p.polygon.getSource === 'function') {
            src = p.polygon.getSource() || [];
          } else if (Array.isArray(p.polygon)) {
            src = p.polygon;
          } else if (Array.isArray(p.line)) {
            src = p.line;
          }
        } catch (e) { src = []; }

        // getSource 返回 [x0, y0, 'L', x1, y1, x2, y2, ...]，中间夹着分段标记字符串。
        // 只取数字，按顺序两两成点，再连成线段。
        const nums = [];
        for (let i = 0; i < src.length; i++) {
          const v = src[i];
          if (typeof v === 'number' && isFinite(v)) nums.push(v);
        }
        for (let i = 0; i + 3 < nums.length; i += 2) {
          outline.push({ x1: nums[i], y1: nums[i + 1], x2: nums[i + 2], y2: nums[i + 3] });
        }
      }
    } catch (e) {}

    if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== ${JSON.stringify(pcbUuid)}) return {ok:false};
    return { ok: true, pads, lines, vias, outline, layers, docReady, debug };
  `, { cliPath: cli, timeoutMs: 120_000 });

  const v = raw.value;
  if (!raw.ok || !v?.ok) throw new Error('读取 PCB 失败');

  const board = buildBoard(v.outline ?? []);
  const layers = analyzeLayers(v.layers ?? {});
  return {
    geometry: {
      pads: v.pads ?? [],
      lines: v.lines ?? [],
      board,
      layerCount: layers.layerCount,
      vias: (v.vias ?? []).map(({ through, ...via }: GeomVia & { through: boolean }) => ({
        ...via, copperSpan: through ? layers.copperOrder : null,
      })),
    },
    layerCount: layers.layerCount,
    layers,
    outlineSegments: (v.outline ?? []).length,
    ...((v as { debug?: unknown }).debug ? { debug: (v as { debug: never }).debug } : {}),
  };
}

/** 把板框线段串成闭合路径并算 bbox */
function buildBoard(segments: Array<{ x1: number; y1: number; x2: number; y2: number }>): GeomBoard | null {
  if (segments.length === 0) return null;

  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of segments) {
    xs.push(s.x1, s.x2);
    ys.push(s.y1, s.y2);
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  // 首尾相接的简单串联（编辑器画的板框通常是有序的）
  const path: Array<{ x: number; y: number }> = [{ x: segments[0]!.x1, y: segments[0]!.y1 }];
  for (const s of segments) path.push({ x: s.x2, y: s.y2 });

  return {
    path,
    bbox: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY },
  };
}
