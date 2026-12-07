/**
 * A 路径构建器：把智能层的决策真正落到编辑器里。
 *
 * 流程（顺序是刻意的）：
 *   1. wisher    → Spec
 *   2. architect → 器件 C 码（只能从真实器件池里挑）
 *   3. 放入编辑器 → 拿**真实位号**与**真实引脚几何**
 *   4. wirer     → 用真实位号生成网络表（而不是我们自己编的 refdes）
 *   5. 画线      → 端点精确对齐引脚坐标
 *
 * 为什么第 3 步在 wirer 之前：
 *   位号由编辑器分配（U1/C1/R1…），如果我们先用假位号生成网络表，
 *   放置后就需要映射，映射错一次整张图就废了。先放后连可以彻底避免这个问题。
 */

import type { LlmProvider } from '../agent/types.ts';
import type { ProductSpec } from '../ir/spec.ts';
import { wishToSpec } from './wisher.ts';
import { planParts, type PartChoice } from './architect.ts';
import { planWiring, type PlacedPart } from './wirer.ts';
import type { LocalPart } from '../lib/partlib/local-lib.ts';
import { loadPool } from '../lib/partlib/part-pool.ts';
import { planStubLabels, auditReadability, isPowerNet, isGroundNet, type StubPlan } from '../lceda/schematic-layout.ts';
import {
  ensureProject,
  ensureBoard,
  findDeviceByLcsc,
  activatePage,
  placeComponent,
  getPinGeometry,
  getDesignator,
  setDesignator,
  addNetLabel,
  createNetFlag,
  drawWire,
  type LcedaContext,
  type DeviceHit,
  type PinGeometry,
} from '../lceda/workflow.ts';

export type AbuildOptions = {
  cliPath?: string;
  sessionId: string;
  projectName?: string;
  boardName?: string;
  /**
   * 元件布局参数（画布单位 0.01inch；A4 幅面约 1170×830）。
   * 间距必须远大于元件本体（实测 bodyBBox 约 60×40 unit），
   * 否则位号、引脚名、网络标签会互相叠压。
   */
  originX?: number;
  originY?: number;
  stepX?: number;
  stepY?: number;
  onStage?: (stage: string, detail: string) => void;
};

export type PlacedDevice = {
  lcsc: string;
  designator: string;
  componentId: string;
  device: DeviceHit;
  pins: PinGeometry[];
  functionId: string;
};

export type AbuildResult = {
  spec: ProductSpec;
  choices: PartChoice[];
  placed: PlacedDevice[];
  skipped: Array<{ lcsc: string; reason: string }>;
  nets: Array<{ name: string; pins: string[] }>;
  wires: Array<{ net: string; wireId: string }>;
  labels: Array<{ net: string; at: [number, number] }>;
  projectId: string;
  schematicName: string;
  pageName: string;
  notes: string[];
};

/** 把编辑器里的引脚几何转成 wirer 认识的 LocalPart 结构 */
function toLocalPart(dev: PlacedDevice): LocalPart {
  return {
    lcsc: dev.lcsc,
    text: '',
    symbolUuid: dev.device.symbolUuid ?? '',
    partId: dev.componentId,
    footprintUuid: dev.device.footprintUuid ?? '',
    deviceUuid: dev.device.uuid,
    title: dev.device.name,
    package: '',
    pins: dev.pins.map((p) => ({
      number: p.pinNumber,
      name: p.pinName,
      // 官方库的 direction 多为 "Undefined"，交给 wirer 的 inferPinType 按名字推断
      type: (p as { direction?: string }).direction ?? 'UNDEFINED',
      x: p.x,
      y: p.y,
    })),
  };
}

/**
 * 归一化位号。
 *
 * 实测：`getState_Designator()` 对刚放置的元件常返回 "U"（只有前缀，没有序号），
 * 多个元件就会全叫 "U"，导致 `U.1` 这类引脚引用撞车、连线全部失败。
 * 所以这里按前缀分组自增，并保证全局唯一。
 */
function uniqueDesignator(raw: string, used: Set<string>): string {
  const base = (raw || '').replace(/[^A-Za-z]/g, '') || 'X';
  let n = 1;
  const taken = new Set(used);
  while (taken.has(`${base}${n}`)) n++;
  const out = `${base}${n}`;
  used.add(out);
  return out;
}

export async function abuild(request: string, provider: LlmProvider, opts: AbuildOptions): Promise<AbuildResult> {
  const stage = (s: string, d: string): void => opts.onStage?.(s, d);
  const notes: string[] = [];

  // ---- 1. Spec ----
  stage('spec', '需求 → Spec');
  const wish = await wishToSpec(provider, request);
  if (!wish.ok) throw new Error(`Spec 生成失败：${wish.error}`);
  const spec = wish.spec;

  // ---- 2. 选型 ----
  stage('select', 'Spec → 器件选型');
  const pool = loadPool();
  if (pool.length === 0) throw new Error('器件池为空，先运行 scripts/build-base-library.ts');
  const arch = await planParts(provider, spec, pool);
  if (!arch.ok) throw new Error(`选型失败：${arch.error}`);

  // ---- 3. 建工程与板 ----
  stage('project', '建工程与原理图');
  const proj = await ensureProject(opts.sessionId, opts.projectName ?? 'wish-a', {
    ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
    reuse: true,
  });
  const board = await ensureBoard(
    { sessionId: opts.sessionId, projectId: proj.projectId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) },
    opts.boardName ?? 'BoardA',
  );
  const ctx: LcedaContext = {
    sessionId: opts.sessionId,
    projectId: proj.projectId,
    schematicName: board.schematicName,
    pageName: board.pageName,
    ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
  };
  await activatePage({ sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) }, board.pageUuid);

  // ---- 4. 放元件（先落位，再拿真实位号与引脚） ----
  stage('place', '放置元件');
  const placed: PlacedDevice[] = [];
  const skipped: Array<{ lcsc: string; reason: string }> = [];
  const seen = new Set<string>();
  const usedDesignators = new Set<string>();

  const stepX = opts.stepX ?? 340;
  const stepY = opts.stepY ?? 240;
  const originX = opts.originX ?? 120;
  const originY = opts.originY ?? 520;
  const perRow = 3;

  for (const [i, choice] of arch.plan.choices.entries()) {
    const code = choice.lcsc.toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);

    const dev = await findDeviceByLcsc({ sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) }, code);
    if (!dev) {
      skipped.push({ lcsc: code, reason: '官方综合库里没有该 C 码（supplierId 精确匹配失败）' });
      continue;
    }

    const x = originX + (i % perRow) * stepX;
    const y = originY - Math.floor(i / perRow) * stepY;
    const { componentId } = await placeComponent(
      { sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) },
      dev,
      x,
      y,
    );
    if (!componentId) {
      skipped.push({ lcsc: code, reason: 'placeComponent 返回空 id' });
      continue;
    }

    const rawDes = await getDesignator({ sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) }, componentId);
    const designator = uniqueDesignator(rawDes, usedDesignators);
    const pins = await getPinGeometry(ctx, componentId);

    placed.push({ lcsc: code, designator, componentId, device: dev, pins, functionId: choice.functionId });
  }

  if (placed.length === 0) throw new Error('没有成功放置任何器件');

  // ---- 4.5 写入位号（刚放置时是 U?，必须显式写入才会显示成 U1） ----
  stage('annotate', '写入位号');
  for (const p of placed) {
    const okWrite = await setDesignator(
      { sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) },
      p.componentId,
      p.designator,
    );
    if (!okWrite) notes.push(`位号写入失败：${p.designator}（${p.lcsc}），编辑器里可能仍显示 U?`);
  }

  // ---- 5. 连线规划（用真实位号） ----
  stage('wire', '连线规划');
  const placedParts: PlacedPart[] = placed.map((p) => ({
    refdes: p.designator,
    lcsc: p.lcsc,
    part: toLocalPart(p),
    functionId: p.functionId,
  }));

  let nets: Array<{ name: string; pins: string[] }> = [];
  const wireResult = await planWiring(provider, spec, placedParts);
  if (wireResult.ok) {
    nets = wireResult.plan.nets;
  } else {
    notes.push(`连线规划失败：${wireResult.error}（已放置器件，但未画线）`);
  }

  // ---- 6. 画线：短线 + 网络标签（不拉长主干） ----
  stage('draw', '绘制引出线与网络标签');
  const wires: Array<{ net: string; wireId: string }> = [];
  const labels: Array<{ net: string; at: [number, number]; labelId: string }> = [];
  const pinByRef = new Map<string, PinGeometry>();
  for (const p of placed) {
    for (const pin of p.pins) pinByRef.set(`${p.designator}.${pin.pinNumber}`, pin);
  }

  const cliCtx = { sessionId: opts.sessionId, ...(opts.cliPath ? { cliPath: opts.cliPath } : {}) };
  const stubPlans: StubPlan[] = [];

  for (const net of nets) {
    const pins: Array<{ ref: string; geom: PinGeometry }> = [];
    for (const ref of net.pins) {
      const geom = pinByRef.get(ref);
      if (geom) pins.push({ ref, geom });
    }
    if (pins.length === 0) continue;
    stubPlans.push(...planStubLabels(net.name, pins));
  }

  // 可读性自检：重叠/过长都记下来
  for (const issue of auditReadability(stubPlans)) notes.push(issue);

  for (const plan of stubPlans) {
    // 短线
    const w = await drawWire(ctx, plan.segment);
    if (w.wireId) wires.push({ net: plan.net, wireId: w.wireId });

    // 末端标签（同名自动连通，不依赖导线相交）
    const labelId = await addNetLabel(ctx, plan.labelAt[0], plan.labelAt[1], plan.net);
    if (labelId) labels.push({ net: plan.net, at: plan.labelAt, labelId });
  }

  // 电源/地额外放符号，符合阅读习惯
  for (const net of nets) {
    const isP = isPowerNet(net.name);
    const isG = isGroundNet(net.name);
    if (!isP && !isG) continue;
    const first = net.pins.map((r) => pinByRef.get(r)).find(Boolean);
    if (!first) continue;
    // 符号放在第一个引脚引出线末端，与标签错开
    await createNetFlag(ctx, isG ? 'Ground' : 'Power', first.x, first.y - 40, net.name);
  }

  return {
    spec,
    choices: arch.plan.choices,
    placed,
    skipped,
    nets,
    wires,
    labels: labels.map((l) => ({ net: l.net, at: l.at })),
    projectId: proj.projectId,
    schematicName: board.schematicName,
    pageName: board.pageName,
    notes,
  };
}

/**
 * 把一个网络的多个引脚连成若干折线。
 *
 * 策略：取最左引脚为主锚点，拉一条水平主干，其余引脚各下一根竖线接到主干。
 * 这样每根线都从引脚坐标精确出发（Source API 不吸附，端点必须精确）。
 */
export function routeNet(coords: Array<[number, number]>): Array<{ points: Array<[number, number]>; label?: boolean }> {
  if (coords.length < 2) return [];
  const sorted = [...coords].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const trunkY = sorted[0]![1];
  const minX = Math.min(...sorted.map((c) => c[0]));
  const maxX = Math.max(...sorted.map((c) => c[0]));

  const out: Array<{ points: Array<[number, number]>; label?: boolean }> = [];

  // 主干（带网络名）
  if (Math.abs(maxX - minX) > 0.001) {
    out.push({ points: [[minX, trunkY], [maxX, trunkY]], label: true });
  } else {
    // 全部共点：不画主干，靠竖线合并
  }

  // 每个引脚到主干的竖线
  for (const [x, y] of sorted) {
    if (Math.abs(y - trunkY) > 0.001) {
      out.push({ points: [[x, trunkY], [x, y]] });
    }
  }

  return out;
}
