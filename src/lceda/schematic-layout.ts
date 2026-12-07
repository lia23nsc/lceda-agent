/**
 * 原理图连线布局：让图"能看懂"，且**不重复标注**。
 *
 * 走过的弯路：
 *   v1 拉水平主干 + 每引脚竖线 → 主干横穿画布，线互相叠压
 *   v2 每引脚一根短线 + 一个标签 → 干净了，但**同一个网络被标注好几次**
 *      （U1 的 VIN 和 CE 都接 VBUS_5V，就出现两个 VBUS_5V 标签，看起来很乱）
 *
 * 现在的做法（也是最接近人工画图的）：
 *   同一网络 → **一条主干 + 若干下垂线 + 只放一个标签**
 *   · 主干取在引脚最密集的那个 y；
 *   · 不同 y 的引脚用竖线下垂到主干；
 *   · 标签只放在主干一端（左端优先）；
 *   · 电源/地额外放一个符号，同样只放一个。
 */

import type { PinGeometry } from '../lceda/workflow.ts';

export type Segment = [[number, number], [number, number]];

export type NetLayout = {
  net: string;
  /** 主干（一条水平线，可能为空） */
  trunk: Segment | null;
  /** 下垂线：每个不在主干上的引脚接一根竖线 */
  drops: Segment[];
  /** 引出短线：主干两端外延，用于放标签 */
  stub: Segment | null;
  /** 标签位置（只放一个） */
  labelAt: [number, number] | null;
  /** 标签朝向 */
  labelSide: 'left' | 'right';
  /** 参与本网络的引脚引用 */
  refs: string[];
};

export const STUB_LENGTH = 20;
/** 多少个单位以内视为"同一行"（引脚高度通常 10） */
const SAME_ROW_TOLERANCE = 30;

export function isPowerNet(net: string): boolean {
  return /^(VCC|VDD|VBUS|VIN|VBAT|\+\d)/i.test(net);
}

export function isGroundNet(net: string): boolean {
  return /^(GND|VSS|AGND|DGND|PGND|EARTH)/i.test(net);
}

/**
 * 把一个网络排成"一条主干 + 一个标签"。
 *
 * 关键：**不再给每个引脚放标签**。标签只在主干端点出现一次。
 */
export function planNetLayout(
  net: string,
  pins: Array<{ ref: string; geom: PinGeometry }>,
  stubLength = STUB_LENGTH,
  /** 该网络在本次布线里的序号，用来错开标签位置（防重叠） */
  netIndex = 0,
): NetLayout {
  const empty: NetLayout = {
    net,
    trunk: null,
    drops: [],
    stub: null,
    labelAt: null,
    labelSide: 'left',
    refs: pins.map((p) => p.ref),
  };
  if (pins.length === 0) return empty;

  // 单个引脚：出一根短线 + 一个标签就够（这是唯一的合法重复场景）
  if (pins.length === 1) {
    const g = pins[0]!.geom;
    const dir = outward(g.side, stubLength);
    const from: [number, number] = [g.x, g.y];
    const to: [number, number] = [g.x + dir[0], g.y + dir[1]];
    return {
      ...empty,
      stub: [from, to],
      labelAt: to,
      labelSide: dir[0] < 0 ? 'left' : 'right',
    };
  }

  // 选主干 y：取引脚最密集的那一行（用众数近似——按 y 分桶后取最大桶）
  const buckets = new Map<number, Array<{ ref: string; geom: PinGeometry }>>();
  for (const p of pins) {
    const key = Math.round(p.geom.y / SAME_ROW_TOLERANCE) * SAME_ROW_TOLERANCE;
    const arr = buckets.get(key) ?? [];
    arr.push(p);
    buckets.set(key, arr);
  }
  let trunkY = pins[0]!.geom.y;
  let best = 0;
  for (const [key, arr] of buckets) {
    if (arr.length > best) {
      best = arr.length;
      trunkY = key;
    }
  }

  // **主干高度按网络序号错开**：两个网络引脚 y 相同时 trunkY 相同，
  // 它们的主干会画在同一条水平线上、直接连成一片 —— 编辑器随即把所有线
  // 合并成一条 polyline（实测三个网络变成 1 条 30 点、net 只剩第一个名字），
  // 电气上就是**短路**。错开 24 单位后各走各的，靠 drops 垂线仍然接到引脚。
  trunkY += (netIndex % 5) * 24;

  const xs = pins.map((p) => p.geom.x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);

  // 主干：覆盖所有引脚的 x 范围
  const trunk: Segment | null = maxX - minX > 0.001 ? [[minX, trunkY], [maxX, trunkY]] : null;

  // 下垂线：不在主干上的引脚各接一根
  const drops: Segment[] = [];
  for (const p of pins) {
    if (Math.abs(p.geom.y - trunkY) > 0.001) {
      drops.push([[p.geom.x, trunkY], [p.geom.x, p.geom.y]]);
    }
  }

  // 标签：只在主干左端外延，放**一个**
  // y 向上偏移，避免压在元件引脚名上（实测正对时 VBUS_5V 会盖住 VIN/CE）
  //
  // **引出线长度必须按网络序号错开**：两个网络的 minX/trunkY 相同时
  // （同一颗 IC 的相邻引脚就是这种情况），引出线末端会落在完全相同的坐标上。
  // 而电源符号（Ground/Power flag）**就锚在引出线末端** —— 实测 VBUS_5V 的标签
  // 和 GND 的电源符号都在 (140,690)，编辑器随即把两条 wire 并成一条 28 点的
  // polyline，三个网络实际**短路**。这是会做出废板的错误。
  const stubLen = stubLength * (1 + (netIndex % 4) * 0.7);
  const stub: Segment = [[minX - stubLen, trunkY], [minX, trunkY]];
  return {
    ...empty,
    trunk,
    drops,
    stub,
    labelAt: [minX - stubLen - stubLength * 0.6, trunkY + 12 + (netIndex % 4) * 16],
    labelSide: 'left',
  };
}

/** 记录一次"引脚出线"（仍用于单引脚网络） */
export type StubPlan = {
  net: string;
  ref: string;
  segment: Segment;
  labelAt: [number, number];
  side: string;
};

function outward(side: string, len: number): [number, number] {
  switch (String(side).toLowerCase()) {
    case 'left':
      return [-len, 0];
    case 'right':
      return [len, 0];
    case 'top':
      return [0, len];
    case 'bottom':
      return [0, -len];
    default:
      return [-len, 0];
  }
}

/** 兼容旧调用：把网络排布展开成"每引脚一段"的形式（不再用于主流程） */
export function planStubLabels(
  net: string,
  pins: Array<{ ref: string; geom: PinGeometry }>,
  stubLength = STUB_LENGTH,
): StubPlan[] {
  const layout = planNetLayout(net, pins, stubLength);
  if (!layout.labelAt) return [];
  return pins.map((p, i) => ({
    net,
    ref: p.ref,
    segment: i === 0 && layout.stub ? layout.stub : ([[p.geom.x, p.geom.y], [p.geom.x, p.geom.y]] as Segment),
    labelAt: i === 0 ? layout.labelAt! : (layout.labelAt as [number, number]),
    side: String(p.geom.side),
  }));
}

/**
 * 可读性自检：返回问题列表。
 * 检查项：同一网络标签是否重复、主干是否过长、标签是否重叠。
 */
export function auditLayout(layouts: NetLayout[]): string[] {
  const issues: string[] = [];

  // 标签重复：同一网络出现多个标签位置
  const byNet = new Map<string, number>();
  for (const l of layouts) {
    if (l.labelAt) byNet.set(l.net, (byNet.get(l.net) ?? 0) + 1);
  }
  for (const [net, count] of byNet) {
    if (count > 1) issues.push(`网络 ${net} 有 ${count} 个标签（应只有 1 个）`);
  }

  // 标签位置重叠
  const seen = new Map<string, string>();
  for (const l of layouts) {
    if (!l.labelAt) continue;
    const key = `${Math.round(l.labelAt[0])},${Math.round(l.labelAt[1])}`;
    const prev = seen.get(key);
    if (prev) issues.push(`标签位置重叠：${prev} 与 ${l.net} 都在 (${key})`);
    else seen.set(key, l.net);
  }

  // 主干过长（超过 A4 宽度一半就值得怀疑布局）
  for (const l of layouts) {
    if (!l.trunk) continue;
    const [[x1], [x2]] = l.trunk;
    if (Math.abs(x2 - x1) > 600) {
      issues.push(`网络 ${l.net} 的主干长 ${Math.round(Math.abs(x2 - x1))} 单位，可能横穿画布`);
    }
  }

  return issues;
}

/** 兼容旧名 */
export function auditReadability(plans: StubPlan[]): string[] {
  const seen = new Map<string, string>();
  const issues: string[] = [];
  for (const p of plans) {
    const key = `${Math.round(p.labelAt[0])},${Math.round(p.labelAt[1])}`;
    const prev = seen.get(key);
    if (prev) issues.push(`标签位置重叠：${prev} 与 ${p.ref} 都在 (${key})`);
    else seen.set(key, p.ref);
  }
  return issues;
}
