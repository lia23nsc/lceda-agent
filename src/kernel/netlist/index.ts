/**
 * 网表推导：从 eprj3 图元反推电气连接关系。
 *
 * 为什么必须自建（而不是读现成字段）：
 *  · 图页上元件的引脚坐标**不落盘**——由符号模板在运行时派生；
 *  · 结点（junction）也**不落盘**——由编辑器按导线端点重合实时推导。
 *  ⇒ 想判定"谁和谁连在一起"，只能自己算几何。
 *
 * 算法：
 *   1. 收集每个 SYMBOL 的引脚锚点（相对坐标）；
 *   2. 对每个 COMPONENT，按位置/旋转/镜像把锚点变换成图页绝对坐标；
 *   3. 收集所有 LINE 段；
 *   4. 并查集：线段端点、引脚点、网络标签点，在容差内视为同一点；
 *   5. 网络命名：优先用挂在导线组上的 NET 标签，否则生成 N$k。
 */

import { parseRecords } from '../../lib/eprj3/record.ts';

export type Point = { x: number; y: number };

export type PinRef = {
  refdes: string;
  pinNumber: string;
  pinName: string;
  pinType: string;
  /** 图页绝对坐标（0.01inch） */
  at: Point;
  componentId: string;
};

export type Net = {
  name: string;
  /** 命名来源：label=网络标签，auto=自动生成 */
  nameSource: 'label' | 'auto';
  pins: PinRef[];
};

export type Netlist = {
  nets: Net[];
  /** 所有引脚（含未连接的） */
  allPins: PinRef[];
  /** 只有一端落点的网络（通常意味着画错了） */
  warnings: string[];
  stats: {
    sheets: number;
    components: number;
    wires: number;
    segments: number;
    labels: number;
  };
};

/** 判定两点是否重合的容差（0.01 inch；0.5 ≈ 0.127mm） */
const EPS = 0.5;

type Doc = {
  uuid: string;
  docType: string;
  atoms: Array<{ type: string; id?: string; payload: Record<string, unknown> }>;
};

function parseDocs(text: string): Doc[] {
  const docs: Doc[] = [];
  let cur: Doc | null = null;
  for (const rec of parseRecords(text)) {
    if (rec.head.type === 'DOCHEAD') {
      const h = rec.payload as { uuid?: string; docType?: string };
      cur = { uuid: String(h.uuid ?? ''), docType: String(h.docType ?? ''), atoms: [] };
      docs.push(cur);
      continue;
    }
    if (!cur || rec.payload === '' || typeof rec.payload !== 'object' || rec.payload === null) continue;
    cur.atoms.push({
      type: rec.head.type,
      ...(rec.head.id ? { id: rec.head.id } : {}),
      payload: rec.payload as Record<string, unknown>,
    });
  }
  return docs;
}

type PinTemplate = { number: string; name: string; type: string; x: number; y: number };

/** 从 SYMBOL 文档抽取引脚模板（含电气类型：类型在伴随 ATTR 上） */
function readSymbolPins(doc: Doc): Map<string, PinTemplate[]> {
  const out = new Map<string, PinTemplate[]>();
  const pins = doc.atoms.filter((a) => a.type === 'PIN');
  if (pins.length === 0) return out;

  // PIN 的名称/编号/类型在同生命周期 ATTR 上，parentId 指回 PIN
  const attrsByParent = new Map<string, Array<{ key: string; value: string }>>();
  for (const a of doc.atoms) {
    if (a.type !== 'ATTR') continue;
    const pid = String(a.payload.parentId ?? '');
    const key = String(a.payload.key ?? '');
    const value = String(a.payload.value ?? '');
    if (!pid || !key) continue;
    const arr = attrsByParent.get(pid) ?? [];
    arr.push({ key, value });
    attrsByParent.set(pid, arr);
  }

  const list: PinTemplate[] = [];
  for (const p of pins) {
    const id = p.id ?? '';
    const attrs = attrsByParent.get(id) ?? [];
    const get = (k: string): string => attrs.find((a) => a.key === k)?.value ?? '';
    list.push({
      number: get('Pin Number'),
      name: get('Pin Name'),
      type: get('Pin Type') || 'UNDEFINED',
      x: Number(p.payload.x ?? 0),
      y: Number(p.payload.y ?? 0),
    });
  }
  out.set(doc.uuid, list);
  return out;
}

/** 按元件的位置/旋转/镜像，把符号局部坐标变换到图页绝对坐标 */
function transform(
  local: Point,
  origin: Point,
  rotationDeg: number,
  mirror: boolean,
): Point {
  let x = local.x;
  let y = local.y;
  if (mirror) x = -x;
  const r = (rotationDeg % 360) * (Math.PI / 180);
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return {
    x: origin.x + x * cos - y * sin,
    y: origin.y + x * sin + y * cos,
  };
}

class UnionFind {
  private parent: number[] = [];
  private rank: number[] = [];

  add(): number {
    const i = this.parent.length;
    this.parent.push(i);
    this.rank.push(0);
    return i;
  }

  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra]! < this.rank[rb]!) this.parent[ra] = rb;
    else if (this.rank[ra]! > this.rank[rb]!) this.parent[rb] = ra;
    else {
      this.parent[rb] = ra;
      this.rank[ra]! += 1;
    }
  }
}

/**
 * 从 eprj3 记录流推导网表。
 * @param text 整份记录流（可含多个文档段）
 */
export function buildNetlist(text: string): Netlist {
  const docs = parseDocs(text);
  const warnings: string[] = [];

  // 符号引脚模板
  const symbolPins = new Map<string, PinTemplate[]>();
  for (const d of docs) {
    if (d.docType.toUpperCase().includes('SYMBOL')) {
      for (const [uuid, pins] of readSymbolPins(d)) symbolPins.set(uuid, pins);
    }
  }

  const sheets = docs.filter((d) => d.docType.toUpperCase() === 'SCH_PAGE');
  let componentCount = 0;
  let wireCount = 0;
  let segmentCount = 0;
  let labelCount = 0;

  const allPins: PinRef[] = [];
  /** 每个视觉点对应的 uf 节点 */
  const uf = new UnionFind();
  const pointIndex: Array<{ p: Point; node: number }> = [];
  const pinNode = new Map<string, number>(); // `${refdes}|${pin}` -> node
  const netLabels = new Map<number, string>();

  const nodeFor = (p: Point): number => {
    for (const it of pointIndex) {
      if (Math.abs(it.p.x - p.x) <= EPS && Math.abs(it.p.y - p.y) <= EPS) return it.node;
    }
    const node = uf.add();
    pointIndex.push({ p, node });
    return node;
  };

  for (const sheet of sheets) {
    // 1) 元件与引脚
    for (const a of sheet.atoms) {
      if (a.type !== 'COMPONENT') continue;
      componentCount++;
      const refdes =
        (sheet.atoms.find(
          (x) => x.type === 'ATTR' && x.payload.parentId === a.id && x.payload.key === 'Designator',
        )?.payload.value as string | undefined) ?? a.id ?? '?';

      // 找该元件绑定的符号：COMPONENT.attrs.SymbolName 是 {uuid,name,source} 的 JSON 串
      let symUuid = '';
      try {
        const attrs = a.payload.attrs as Record<string, string> | undefined;
        const raw = attrs?.SymbolName;
        if (typeof raw === 'string' && raw.trim().startsWith('{')) {
          symUuid = String((JSON.parse(raw) as { uuid?: string }).uuid ?? '');
        }
      } catch {
        // 解析失败按未绑定处理
      }

      const pins = symbolPins.get(symUuid) ?? [];
      const origin = { x: Number(a.payload.x ?? 0), y: Number(a.payload.y ?? 0) };
      const rotation = Number(a.payload.rotation ?? 0);
      const mirror = Boolean(a.payload.isMirror);

      for (const pin of pins) {
        const at = transform({ x: pin.x, y: pin.y }, origin, rotation, mirror);
        const node = nodeFor(at);
        pinNode.set(`${refdes}|${pin.number}`, node);
        allPins.push({
          refdes,
          pinNumber: pin.number,
          pinName: pin.name,
          pinType: pin.type,
          at,
          componentId: a.id ?? '',
        });
      }
    }

    // 2) 导线（WIRE 组 + LINE 段）
    const wires = new Map<string, { node: number | null; label?: string }>();
    for (const a of sheet.atoms) {
      if (a.type === 'WIRE' && a.id) wires.set(a.id, { node: null });
    }

    for (const a of sheet.atoms) {
      if (a.type !== 'LINE') continue;
      const groupId = String(a.payload.lineGroup ?? '');
      if (!wires.has(groupId)) continue; // 悬空段：不属于任何 WIRE 组
      segmentCount++;
      const p1 = { x: Number(a.payload.startX ?? 0), y: Number(a.payload.startY ?? 0) };
      const p2 = { x: Number(a.payload.endX ?? 0), y: Number(a.payload.endY ?? 0) };
      const n1 = nodeFor(p1);
      const n2 = nodeFor(p2);
      uf.union(n1, n2);
      const w = wires.get(groupId)!;
      if (w.node === null) w.node = n1;
      else uf.union(w.node, n1);
    }
    wireCount += wires.size;

    // 3) 网络标签：挂在 WIRE 上的 ATTR(key=NET)
    for (const a of sheet.atoms) {
      if (a.type !== 'ATTR') continue;
      if (String(a.payload.key ?? '') !== 'NET') continue;
      const pid = String(a.payload.parentId ?? '');
      const w = wires.get(pid);
      if (!w || w.node === null) continue;
      const name = String(a.payload.value ?? '');
      if (!name) continue;
      labelCount++;
      netLabels.set(uf.find(w.node), name);
    }
  }

  // 4) 汇总网络
  const netsByRoot = new Map<number, Net>();
  for (const pin of allPins) {
    const node = pinNode.get(`${pin.refdes}|${pin.pinNumber}`);
    if (node === undefined) continue;
    const root = uf.find(node);
    let net = netsByRoot.get(root);
    if (!net) {
      const label = netLabels.get(root);
      net = { name: label ?? '', nameSource: label ? 'label' : 'auto', pins: [] };
      netsByRoot.set(root, net);
    }
    net.pins.push(pin);
  }

  // 未被任何导线连上的引脚：单独成网（用其自身坐标定位）
  const connected = new Set(netsByRoot.values().flatMap((n) => n.pins.map((p) => `${p.refdes}|${p.pinNumber}`)));
  for (const pin of allPins) {
    if (connected.has(`${pin.refdes}|${pin.pinNumber}`)) continue;
    const node = pinNode.get(`${pin.refdes}|${pin.pinNumber}`);
    if (node === undefined) continue;
    const root = uf.find(node);
    let net = netsByRoot.get(root);
    if (!net) {
      net = { name: '', nameSource: 'auto', pins: [] };
      netsByRoot.set(root, net);
    }
    net.pins.push(pin);
  }

  // 命名
  const nets = [...netsByRoot.values()];
  let autoIdx = 1;
  for (const n of nets) {
    if (!n.name) n.name = `N$${autoIdx++}`;
  }

  // 提示
  for (const n of nets) {
    if (n.pins.length === 1) {
      warnings.push(`网络 ${n.name} 只有 1 个引脚（${n.pins[0]!.refdes}.${n.pins[0]!.pinNumber}）`);
    }
  }

  return {
    nets: nets.sort((a, b) => b.pins.length - a.pins.length || a.name.localeCompare(b.name)),
    allPins,
    warnings,
    stats: {
      sheets: sheets.length,
      components: componentCount,
      wires: wireCount,
      segments: segmentCount,
      labels: labelCount,
    },
  };
}
