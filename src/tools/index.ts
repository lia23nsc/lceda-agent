/**
 * 12 个工具的注册表——这是 Agent 与内核之间唯一的契约面。
 *
 * 约定：
 *  · 已实现的工具真干活；未实现的工具**明确标记** `implemented: false`，
 *    调用时返回 TOOL_NOT_IMPLEMENTED，绝不返回假数据；
 *  · 所有工具返回结构化结果，错误码稳定（外部可依赖）。
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { ToolRegistry, sha256File } from '../agent/session.ts';
import type { ToolContext, ToolResult } from '../agent/types.ts';
import { ProjectFile } from '../lib/eprj3/doc.ts';
import { clientId, stableId, stableUuid } from '../lib/eprj3/ids.ts';
import { validateSourceFile } from '../lib/eprj3/validate.ts';
import { writeEpro2 } from '../lib/eprj3/epro2.ts';
import { precheckForImport } from '../lib/eprj3/precheck.ts';
import { edaProject, edaPlace, edaWiring, edaInspect, edaSnapshot, edaSearch, edaCheck } from './eda.ts';
import { edaFab } from './eda-fab.ts';
import { guardEdaProject } from '../lceda/project-guard.ts';
import { edaPcbSync, edaPcbLayout, edaPcbStatus } from './eda-pcb.ts';
import { edaPcbFixPads } from './eda-pad-fix.ts';
import { edaCheckFootprint } from './eda-check-footprint.ts';
import { edaPcbRoute } from './eda-route.ts';
import { edaPcbRules, RULE_PRESETS } from './eda-rules.ts';
import { edaPcbOutline } from './eda-outline.ts';
import { edaPcbPour } from './eda-pour.ts';
import { edaPcbSilkscreen } from './eda-silk.ts';
import { edaRemove, edaReplace } from './eda-change.ts';
import { edaReview } from './eda-review.ts';
import { parseRecords } from '../lib/eprj3/record.ts';
import { emitComponent, emitSymbol, emitWire, type SymbolDef } from '../kernel/emitter/sch.ts';
import { emitWiring, absolutePin } from '../kernel/emitter/wiring.ts';
import { mmToUnit } from '../ir/units.ts';
import { select, type PartCandidate, type SlotRequirement } from '../kernel/selection/index.ts';
import { validateSpec, type ProductSpec } from '../ir/spec.ts';
import { fetchPartSource } from '../lib/partlib/build.ts';
import { loadPool } from '../lib/partlib/part-pool.ts';
import { findSubstitutes } from '../lib/partlib/substitute.ts';
import { refdesPrefix } from '../lib/partlib/refdes.ts';
import { emitSymbolFromShape } from '../lib/shape/symbol.ts';
import { emitFootprintFromShape } from '../lib/shape/footprint.ts';
import { emitDevice } from '../lib/shape/device.ts';
import { buildNetlist } from '../kernel/netlist/index.ts';
import { runErc, ercSummary } from '../kernel/checker/erc.ts';
import { generatePcb } from '../kernel/emitter/pcbgen.ts';
import { fingerprint, compareFingerprints, savePlan, loadPlan } from '../kernel/changeset/index.ts';
import { readLocalPart } from '../lib/partlib/local-lib.ts';
import { runDrc } from '../kernel/checker/drc.ts';
import { runDfm, contextFromPcb, loadDfmTable } from '../kernel/checker/dfm.ts';

const PROJECT_ID = 'agent-project';

/** 演示用最小器件：0805 LED */
const LED: SymbolDef = {
  key: 'led-0805',
  title: 'LED-0805',
  description: 'Generic 0805 LED',
  body: { x1: -1.27, y1: -1.27, x2: 1.27, y2: 1.27 },
  pins: [
    { number: '1', name: 'A', type: 'PASSIVE', x: -3.81, y: 0, modelRotation: 180 },
    { number: '2', name: 'K', type: 'PASSIVE', x: 3.81, y: 0, modelRotation: 0 },
  ],
};

const RES: SymbolDef = {
  key: 'res-0805',
  title: 'RES-0805',
  description: 'Generic 0805 resistor',
  body: { x1: -1.27, y1: -1.27, x2: 1.27, y2: 1.27 },
  pins: [
    { number: '1', name: '1', type: 'PASSIVE', x: -3.81, y: 0, modelRotation: 180 },
    { number: '2', name: '2', type: 'PASSIVE', x: 3.81, y: 0, modelRotation: 0 },
  ],
};

function outDir(ctx: ToolContext): string {
  const dir = join(ctx.session.state.projectDir, 'build');
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// 规格
// ---------------------------------------------------------------------------

async function specNew(input: { spec?: unknown }): Promise<ToolResult> {
  if (!input.spec) {
    return {
      ok: false,
      error: {
        code: 'SPEC_REQUIRED',
        message: '未提供 spec 对象',
        fixHint: '结构化规格必须由 LLM 生成或用户提供；本工具不做自由文本猜测',
      },
    };
  }
  return { ok: true, data: input.spec };
}

async function specValidate(input: { spec: unknown }): Promise<ToolResult> {
  const diags = validateSpec(input.spec);
  const errors = diags.filter((d) => d.severity === 'error');
  return {
    ok: errors.length === 0,
    data: { usable: errors.length === 0, spec: input.spec },
    diagnostics: diags.map((d) => ({
      code: d.code,
      severity: d.severity,
      ruleId: 'spec',
      message: d.message,
      loc: { field: d.path },
      ...(d.fixHint ? { fixHint: d.fixHint } : {}),
    })),
    ...(errors.length > 0
      ? { error: { code: 'SPEC_INVALID', message: `${errors.length} 项错误`, fixHint: errors[0]!.message } }
      : {}),
  } as ToolResult;
}

// ---------------------------------------------------------------------------
// 选型
// ---------------------------------------------------------------------------

async function selectTool(input: {
  slot: string;
  candidates: PartCandidate[];
  requirement: SlotRequirement;
}): Promise<ToolResult> {
  const r = select(input.slot, input.candidates, input.requirement);
  const ok = r.tiers !== null;
  return {
    ok,
    data: r,
    diagnostics: r.diagnostics,
    ...(ok ? {} : { error: { code: 'SELECT_FAILED', message: r.diagnostics[0]?.message ?? '无可用方案' } }),
  } as ToolResult;
}

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------

async function genSchematic(input: { parts?: string[]; nets?: Array<{ name: string; pins: string[] }> }, ctx: ToolContext): Promise<ToolResult> {
  const client = clientId();
  const sheetUuid = stableUuid(`sheet/${PROJECT_ID}/1`);
  const schUuid = stableUuid(`sch/${PROJECT_ID}`);
  const boardUuid = stableUuid(`board/${PROJECT_ID}`);
  const sheetKey = `sheet/${PROJECT_ID}/1`;
  const parts = (input?.parts ?? []).filter((p) => /^C\d+$/i.test(p));
  const nets = input?.nets ?? [];
  // 位号前缀要按器件类别取，需要器件池。加载失败就退化为型号首字母。
  let partPool: Array<{ lcsc: string; category: string }> = [];
  try {
    partPool = (await loadPool()) as unknown as Array<{ lcsc: string; category: string }>;
  } catch {
    /* 池子读不到就用兜底 */
  }
  let wireStats: { wires: number; segments: number; skipped: string[] } = { wires: 0, segments: 0, skipped: [] };
  const notes: string[] = [];

  const file = new ProjectFile(client, 1700000000000);

  type Placed = { refdes: string; partId: string; symbolUuid: string; footprintUuid?: string; deviceUuid?: string; fpName?: string; name: string; xMm?: number; yMm?: number; pins?: Array<{ number: string; x: number; y: number }> };
  const placed: Placed[] = [];

  if (parts.length > 0) {
    // 真实器件：逐个从官方库拉取并生成 SYMBOL 文档
    for (const [i, code] of parts.entries()) {
      // 本地库优先：已构建过的器件直接拼接，不联网（官方接口会 403 限流）
      const local = readLocalPart(code);
      if (local) {
        for (const line of local.text.split('\n')) {
          if (line.trim()) file.appendRaw(line);
        }
        const layout0 = (ctx.session.state.design as { layout?: Record<string, { refdes: string; x: number; y: number }> } | null)?.layout ?? {};
        let slot0 = layout0[code.toUpperCase()];
        if (!slot0) {
          const used = new Set(Object.values(layout0).map((l) => l.refdes));
          const usedSlots = new Set(Object.values(layout0).map((l) => `${l.x},${l.y}`));
          let n = 1;
          // **位号前缀按器件类别取，不能取型号前几个字符。**
          // 之前是 `title.slice(0,3)`，于是 KT-0603R → KT1、0603WAF2200T5E → 0601，
          // 原理图上出现「KT1」「0601」这种不可读的位号，也没法按位号找料。
          // 标准做法：电阻 R、电容 C、LED/二极管 D、三极管 Q、晶振 Y、IC U。
          // 类别从器件池查（PartMeta 只有 Basic/Extended 供应类别，不是器件类别）。
          const catL = (partPool.find((p) => p.lcsc.toUpperCase() === code.toUpperCase())?.category ?? '').toLowerCase();
          const prefix = refdesPrefix(catL, local.title);
          while (used.has(`${prefix}${n}`)) n++;
          let idx = 0; let x = 40; let y = -50;
          while (usedSlots.has(`${x},${y}`)) { idx++; x = 40 + (idx % 4) * 60; y = -50 - Math.floor(idx / 4) * 60; }
          slot0 = { refdes: `${prefix}${n}`, x, y };
          layout0[code.toUpperCase()] = slot0;
        }
        ctx.session.state.design = { ...(ctx.session.state.design as object | null ?? {}), layout: layout0 };
        placed.push({
          refdes: slot0.refdes,
          partId: local.partId,
          symbolUuid: local.symbolUuid,
          footprintUuid: local.footprintUuid,
          deviceUuid: local.deviceUuid,
          fpName: local.package,
          name: local.title,
          xMm: slot0.x,
          yMm: slot0.y,
          pins: local.pins,
        });
        notes.push(`${code}: 来自本地库`);
        continue;
      }

      let src;
      try {
        src = await fetchPartSource(code, { timeoutMs: 15_000 });
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'PART_FETCH_FAILED',
            message: `拉取 ${code} 失败：${(err as Error).message}`,
            fixHint: '确认 C 码有效且网络可达；也可先用 --offline 走缓存快照',
          },
        };
      }
      if (src.warnings.length) {
        const byReason: Record<string, number> = {};
        for (const w of src.warnings) byReason[w.reason] = (byReason[w.reason] ?? 0) + 1;
        notes.push(`${code}: ${Object.entries(byReason).map(([k, v]) => `${k}×${v}`).join(', ')}`);
      }
      const symbolUuid = stableUuid(`symbol/${code}`);
      // refdes 与摆放位置「分配即固定」：存在 session 里，下次改版复用，
      // 避免新增器件把已有器件的编号和坐标挤走（那会让"零 diff"失效）。
      const layout = (ctx.session.state.design as { layout?: Record<string, { refdes: string; x: number; y: number }> } | null)?.layout ?? {};
      let slot = layout[code.toUpperCase()];
      if (!slot) {
        const used = new Set(Object.values(layout).map((l) => l.refdes));
        const usedSlots = new Set(Object.values(layout).map((l) => `${l.x},${l.y}`));
        let n = 1;
        // **位号前缀按器件类别取，不能取型号前几个字符。**
        // 之前是 `mpn.slice(0,3)`，于是 KT-0603R → KT1、0603WAF2200T5E → 0601，
        // 原理图上出现「KT1」「0601」这种不可读的位号，也没法按位号找料。
        // 标准做法：电阻 R、电容 C、LED/二极管 D、三极管 Q、晶振 Y、IC U。
        // 类别要从器件池查（PartMeta 只有 Basic/Extended 这种供应类别，不是器件类别）。
        const cat = (partPool.find((p) => p.lcsc.toUpperCase() === code.toUpperCase())?.category ?? '').toLowerCase();
        const prefix = refdesPrefix(cat, src.meta.mpn ?? '');
        while (used.has(`${prefix}${n}`)) n++;
        // 找一个没被占用的网格位
        let idx = 0;
        let x = 40;
        let y = -50;
        while (usedSlots.has(`${x},${y}`)) {
          idx++;
          x = 40 + (idx % 4) * 60;
          y = -50 - Math.floor(idx / 4) * 60;
        }
        slot = { refdes: `${prefix}${n}`, x, y };
        layout[code.toUpperCase()] = slot;
      }
      const refdes = slot.refdes;
      ctx.session.state.design = { ...(ctx.session.state.design as object | null ?? {}), layout };
      let partId = '';
      file.doc('SYMBOL', symbolUuid, (d) => {
        const info = emitSymbolFromShape(
          d,
          {
            key: code.toUpperCase(),
            title: src!.meta.mpn || code,
            description: src!.meta.package,
            bbox: src!.symbol.bbox,
            pins: src!.symbol.pins,
            rects: src!.symbol.rects,
            ellipses: src!.symbol.ellipses,
          },
          PROJECT_ID,
        );
        partId = info.partId;
      });

      // 封装（内嵌，单位 mil）
      const footprintUuid = stableUuid(`footprint/${code}`);
      const fpItems = src.footprint.items;
      file.doc('FOOTPRINT', footprintUuid, (d) => {
        emitFootprintFromShape(
          d,
          {
            key: code.toUpperCase(),
            title: src!.meta.package || code,
            description: '',
            origin: {
              x: src!.footprint.bbox.x + src!.footprint.bbox.width / 2,
              y: src!.footprint.bbox.y + src!.footprint.bbox.height / 2,
            },
            pads: fpItems.filter((x) => x.kind === 'pad'),
            polys: fpItems.filter((x) => x.kind === 'poly'),
            tracks: fpItems.filter((x) => x.kind === 'track'),
            circles: fpItems.filter((x) => x.kind === 'circle'),
          },
          PROJECT_ID,
        );
      });

      // 器件绑定（图形 + 焊盘 + 参数）
      const deviceUuid = stableUuid(`device/${code}`);
      file.doc('DEVICE', deviceUuid, (d) => {
        emitDevice(d, {
          key: code.toUpperCase(),
          title: src!.meta.mpn || code,
          symbolUuid,
          footprintUuid,
          meta: src!.meta,
        });
      });

      placed.push({ refdes, partId, symbolUuid, footprintUuid, deviceUuid, fpName: src.meta.package, name: src.meta.mpn || code, pins: src.symbol.pins.map((pin) => ({ number: pin.number, x: pin.x, y: pin.y })) });
    }
  } else {
    // 无 parts 时的最小示例（不是真实器件，仅用于跑通链路）
    //
    // **必须至少两个器件**：连线逻辑只画「≥2 引脚」的网络（单引脚网络不画线），
    // 所以单器件示例不可能产生任何有效网络，ERC 必然判电路不通。
    // 之前这里只有一个 D1，示例工程长期处于"未连通"状态，
    // 只因 ERC 当时把单引脚网络判成 warning 才没暴露——看起来通过、实际是废的。
    const ledUuid = stableUuid(`symbol/${LED.key}`);
    const resUuid = stableUuid(`symbol/${RES.key}`);
    let ledPartId = '';
    let resPartId = '';
    file.doc('SYMBOL', ledUuid, (d) => {
      ledPartId = emitSymbol(d, LED, ledUuid, PROJECT_ID).partId;
    });
    file.doc('SYMBOL', resUuid, (d) => {
      resPartId = emitSymbol(d, RES, resUuid, PROJECT_ID).partId;
    });
    placed.push(
      {
        refdes: 'D1',
        partId: ledPartId,
        symbolUuid: ledUuid,
        name: LED.title,
        pins: LED.pins.map((pin) => ({ number: pin.number, x: pin.x, y: pin.y })),
      },
      {
        refdes: 'R1',
        partId: resPartId,
        symbolUuid: resUuid,
        name: RES.title,
        pins: RES.pins.map((pin) => ({ number: pin.number, x: pin.x, y: pin.y })),
      },
    );
    // 完整拓扑：VCC → R1（限流）→ 中点 → D1 → GND
    if (nets.length === 0) {
      nets.push(
        { name: 'VCC_5V', pins: ['R1.1'], note: '示例电源' },
        { name: 'LED_MID', pins: ['R1.2', 'D1.1'], note: '限流电阻到 LED 阳极' },
        { name: 'GND', pins: ['D1.2'], note: '示例地' },
      );
    }
    notes.push('未指定 parts，使用内置示例器件（非真实料号）');
  }

  file.doc('SCH_PAGE', sheetUuid, (d) => {
    d.meta({ schematic: schUuid, title: 'Page 1', source: '', zIndex: 0 });
    d.canvas({ originX: 0, originY: 0 });
    placed.forEach((p) => {
      const slot = (ctx.session.state.design as { layout?: Record<string, { refdes: string; x: number; y: number }> } | null)?.layout;
      const pos = slot ? Object.values(slot).find((s) => s.refdes === p.refdes) : undefined;
      const x = pos?.x ?? 40;
      const y = pos?.y ?? -50;
      emitComponent(d, sheetKey, p.partId, p.symbolUuid, p.name, { refdes: p.refdes, x, y }, {
        footprintName: p.fpName,
        ...(p.footprintUuid ? { footprintUuid: p.footprintUuid } : {}),
        ...(p.deviceUuid ? { deviceUuid: p.deviceUuid } : {}),
      });
    });

    // 连线：把模型给出的网络方案画成 WIRE + LINE + NET 标签
    if (nets && nets.length > 0) {
      const wireNets: Array<{ name: string; pins: Array<{ ref: string; x: number; y: number }> }> = [];
      for (const n of nets) {
        const pins: Array<{ ref: string; x: number; y: number }> = [];
        for (const ref of n.pins) {
          const [rd, pinNo] = ref.split('.');
          const comp = placed.find((pp) => pp.refdes === rd);
          if (!comp || !comp.pins) continue;
          const pin = comp.pins.find((x2) => x2.number === pinNo);
          if (!pin) continue;
          const abs = absolutePin(
            { refdes: comp.refdes, xUnit: mmToUnit(comp.xMm ?? 40), yUnit: mmToUnit(comp.yMm ?? -50) },
            pin,
          );
          pins.push({ ref: abs.ref, x: abs.x, y: abs.y });
        }
        // **单引脚网络也要传下去**：之前这里 `>= 2` 直接过滤，
        // 导致 VBUS_5V / GND 这类只有一个脚的电源网络完全丢失名字，
        // 引脚退化成 N$1 / N$2，被 ERC 当信号网络报错。
        // emitWiring 会给单引脚网络画引出线并贴标签。
        if (pins.length >= 1) wireNets.push({ name: n.name, pins });
      }
      const wr = emitWiring(d, sheetKey, wireNets);
      wireStats = { wires: wr.wires, segments: wr.segments, skipped: wr.skipped };
    }
  });
  file.doc('SCH', schUuid, (d) => d.meta({ board: boardUuid, title: 'Schematic', source: '', zIndex: 0 }));
  file.doc('BOARD', boardUuid, (d) => d.meta({ title: 'Board', zIndex: 0 }));

  const path = join(outDir(ctx), 'proj.eprj3');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, file.text(), 'utf-8');
  // 保留 layout，供下次改版复用（这是"零 diff"的前提）
  const prevLayout =
    (ctx.session.state.design as { layout?: Record<string, { refdes: string; x: number; y: number }> } | null)?.layout ?? {};
  ctx.session.state.design = {
    sheet: sheetUuid,
    components: placed.map((p) => p.refdes),
    layout: prevLayout,
  };
  const rev = ctx.session.bumpRevision('gen:原理图', ['build/proj.eprj3']);

  return {
    ok: true,
    data: {
      path,
      records: file.lineCount,
      bytes: Buffer.byteLength(file.text()),
      components: placed.length,
      partCount: parts.length,
      wiring: wireStats,
      notes,
      rev,
    },
  };
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

async function verifyTool(input: { layers?: string[] }, ctx: ToolContext): Promise<ToolResult> {
  const path = join(ctx.session.state.projectDir, 'build', 'proj.eprj3');
  if (!existsSync(path)) {
    return {
      ok: false,
      error: {
        code: 'ARTIFACT_MISSING',
        message: '尚未生成 build/proj.eprj3，无法校验',
        fixHint: '先调用 wish_gen_schematic 生成原理图',
      },
    };
  }
  const report = validateSourceFile(path);
  const schemaOk = report.ok && report.summary.warning === 0;

  const layers = [
    {
      id: 'schema',
      status: schemaOk ? 'pass' : 'fail',
      summary: `error=${report.summary.error} warning=${report.summary.warning}`,
      diagnostics: report.diagnostics,
    },
    (() => {
      try {
        const nl = buildNetlist(readFileSync(path, 'utf-8'));
        const diags = runErc(nl);
        const sum = ercSummary(diags, nl);
        return {
          id: 'erc',
          status: sum.errors > 0 ? 'fail' : sum.warnings > 0 ? 'warn' : 'pass',
          summary: `${sum.errors} error / ${sum.warnings} warning / ${sum.nets} 网络 / ${sum.pins} 引脚`,
          diagnostics: diags,
        };
      } catch (err) {
        return {
          id: 'erc',
          status: 'fail' as const,
          summary: `网表推导失败：${(err as Error).message}`,
          diagnostics: [],
        };
      }
    })(),
    { id: 'sch', status: 'skip', summary: '检查器未实现', diagnostics: [] },
    (() => {
      const pcbPath = join(ctx.session.state.projectDir, 'build', 'proj.pcb.eprj3');
      if (!existsSync(pcbPath)) {
        return { id: 'pcb', status: 'skip' as const, summary: '尚未生成 PCB（wish_gen_pcb）', diagnostics: [] };
      }
      try {
        const txt = readFileSync(pcbPath, 'utf-8');
        const { diagnostics, geometry } = runDrc(txt);
        const errors = diagnostics.filter((x) => x.severity === 'error').length;
        const warns = diagnostics.filter((x) => x.severity === 'warning').length;
        return {
          id: 'pcb',
          status: errors > 0 ? ('fail' as const) : warns > 0 ? ('warn' as const) : ('pass' as const),
          summary: `${geometry.pads.length} 焊盘 / ${geometry.lines.length} 走线 / ${errors} error / ${warns} warning`,
          diagnostics,
        };
      } catch (err) {
        return { id: 'pcb', status: 'fail' as const, summary: `DRC 失败：${(err as Error).message}`, diagnostics: [] };
      }
    })(),
    (() => {
      const pcbPath = join(ctx.session.state.projectDir, 'build', 'proj.pcb.eprj3');
      if (!existsSync(pcbPath)) {
        return { id: 'fab', status: 'skip' as const, summary: '尚未生成 PCB', diagnostics: [] };
      }
      try {
        const table = loadDfmTable('cn');
        if (!table) {
          return { id: 'fab', status: 'skip' as const, summary: '规则表缺失（rules/dfm-jlc-cn.yaml）', diagnostics: [] };
        }
        const txt = readFileSync(pcbPath, 'utf-8');
        const { diagnostics, checked, skipped } = runDfm(contextFromPcb(txt), table);
        const errors = diagnostics.filter((x) => x.severity === 'error').length;
        return {
          id: 'fab',
          status: errors > 0 ? ('fail' as const) : ('pass' as const),
          summary: `DFM 按 ${table.site} 站表检查 ${checked.length} 条 / 跳过 ${skipped.length} 条 / ${errors} error`,
          diagnostics,
        };
      } catch (err) {
        return { id: 'fab', status: 'fail' as const, summary: `DFM 失败：${(err as Error).message}`, diagnostics: [] };
      }
    })(),
    { id: 'metrics', status: 'skip', summary: '检查器未实现', diagnostics: [] },
  ];

  const filtered = input.layers ? layers.filter((l) => input.layers!.includes(l.id)) : layers;
  const failed = filtered.filter((l) => l.status === 'fail');

  return {
    ok: failed.length === 0,
    data: { layers: filtered, allPass: failed.length === 0 },
    diagnostics: report.diagnostics,
    ...(failed.length
      ? { error: { code: 'VERIFY_FAILED', message: `${failed.length} 层未通过` } }
      : {}),
  } as ToolResult;
}

// ---------------------------------------------------------------------------
// 吸收人工改动（ticket diff）
// ---------------------------------------------------------------------------

async function absorbTool(input: { path: string }, ctx: ToolContext): Promise<ToolResult> {
  const prev = join(ctx.session.state.projectDir, 'build', 'proj.eprj3');
  let oldText = '';
  try {
    oldText = readFileSync(prev, 'utf-8');
  } catch {
    oldText = '';
  }
  const newText = readFileSync(input.path, 'utf-8');

  const index = (text: string) => {
    const m = new Map<string, { ticket: number; hash: string }>();
    for (const rec of parseRecords(text)) {
      const key = `${rec.head.type}/${rec.head.id ?? '(singleton)'}`;
      const hash = createHash('sha1').update(JSON.stringify(rec.payload)).digest('hex').slice(0, 12);
      const prevRec = m.get(key);
      if (!prevRec || rec.head.ticket >= prevRec.ticket) m.set(key, { ticket: rec.head.ticket, hash });
    }
    return m;
  };

  const a = index(oldText);
  const b = index(newText);
  const added = [...b.keys()].filter((k) => !a.has(k));
  const removed = [...a.keys()].filter((k) => !b.has(k));
  const changed = [...b.keys()].filter((k) => {
    const o = a.get(k);
    return o && (b.get(k)!.ticket > o.ticket || b.get(k)!.hash !== o.hash);
  });

  // 人工改动一律转 soft lock，后续改版不覆盖
  const lockPrefix = `user-${Date.now()}`;
  let i = 0;
  for (const key of [...added, ...changed]) {
    ctx.session.state.locks.push({ id: `${lockPrefix}-${i++}`, text: `人工改动：${key}`, strength: 'soft', source: 'user' });
  }

  return { ok: true, data: { added: added.length, removed: removed.length, changed: changed.length, lockedAs: 'soft', rev: ctx.session.bumpRevision('absorb:吸收人工改动', []) } };
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

async function exportTool(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const dir = outDir(ctx);
  const proj = join(dir, 'proj.eprj3');
  const report = validateSourceFile(proj);

  const artifacts = [
    { path: 'proj.eprj3', kind: 'eda-project' as const },
  ].map((a) => {
    const buf = readFileSync(join(dir, a.path));
    return {
      path: a.path,
      kind: a.kind,
      sha256: sha256File(buf),
      bytes: buf.length,
      verified: [{ checker: 'schema', ok: report.ok && report.summary.warning === 0 }],
    };
  });

  const manifest = {
    generator: { name: 'wish', version: '0.1.0' },
    artifacts,
    checks: { schemaOk: report.ok, error: report.summary.error, warning: report.summary.warning },
    reproduce: `wish run --project ${ctx.session.state.projectDir}`,
    environment: { node: process.version },
    generatedAt: new Date().toISOString(),
  };

  // 额外产出：嘉立创EDA 专业版能导入的工程归档（.epro2 = zip(project2.json + .epru)）
  try {
    // 导入前自检：把"编辑器能不能认"的硬约束跑一遍
    const pre = precheckForImport(readFileSync(proj, 'utf-8'));
    if (!pre.ok) {
      const fatals = pre.issues.filter((i) => i.level === 'fatal');
      ctx.session.log(`[export] ⚠ 导入前自检未通过（${fatals.length} 项致命）：`);
      for (const i of fatals.slice(0, 5)) ctx.session.log(`  ✘ [${i.code}] ${i.message}`);
      diagnostics.push(
        ...fatals.map((i) => ({
          code: i.code,
          severity: 'error' as const,
          ruleId: 'kernel/precheck',
          message: i.message,
          ...(i.hint ? { fixHint: i.hint } : {}),
        })),
      );
    } else {
      ctx.session.log(
        `[export] ✔ 导入前自检通过（${pre.stats.documents} 文档 / ${pre.stats.components} 元件 / 0 悬空引用）`,
      );
    }

    const title = `wish-${basename(ctx.session.state.projectDir)}`;
    const epro2 = writeEpro2(join(dir, `${title}.epro2`), {
      title,
      epru: readFileSync(proj, 'utf-8'),
      introduction: '由 wish agent 生成',
      description: 'SYMBOL + FOOTPRINT + DEVICE 已内嵌，可直接在专业版打开',
    });
    const buf = readFileSync(join(dir, `${title}.epro2`));
    artifacts.push({
      path: `${title}.epro2`,
      kind: 'eda-project',
      sha256: sha256File(buf),
      bytes: buf.length,
      verified: [{ checker: 'zip-structure', ok: epro2.entries.includes('project2.json') && epro2.entries.some((e) => e.endsWith('.epru')) }],
    });
    manifest.artifacts = artifacts;
  } catch (err) {
    ctx.session.log(`[export] epro2 打包失败：${(err as Error).message}`);
  }
  writeFileSync(join(dir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  writeFileSync(
    join(dir, 'verify.json'),
    JSON.stringify({ layers: [{ id: 'schema', ok: report.ok, summary: report.summary }], diagnostics: report.diagnostics }, null, 2),
    'utf-8',
  );

  ctx.session.state.artifacts = artifacts;
  ctx.session.bumpRevision('export', artifacts.map((a) => a.path));

  return { ok: true, data: { artifacts, manifestPath: join(dir, 'MANIFEST.json') } };
}

// ---------------------------------------------------------------------------
// 增量改版
// ---------------------------------------------------------------------------

async function changeTool(
  input: { request: string; parts?: string[] },
  ctx: ToolContext,
): Promise<ToolResult> {
  const projPath = join(ctx.session.state.projectDir, 'build', 'proj.eprj3');
  if (!existsSync(projPath)) {
    return {
      ok: false,
      error: {
        code: 'ARTIFACT_MISSING',
        message: '尚未生成 build/proj.eprj3，无法建立变更基线',
        fixHint: '先调用 wish_gen_schematic',
      },
    };
  }

  const baseline = fingerprint(readFileSync(projPath, 'utf-8'));

  // 与 hard 锁定约束求交：请求里提到被锁定的内容就拒绝
  const locksTouched = ctx.session.state.locks
    .filter((l) => l.strength === 'hard')
    .filter((l) => input.request.includes(l.text.replace(/[，。].*$/, '').slice(0, 8)))
    .map((l) => l.id);

  const planId = `chg-${Date.now().toString(36)}`;
  const plan = {
    id: planId,
    createdAt: new Date().toISOString(),
    request: input.request,
    parts: (input.parts ?? []).filter((p) => /^C\d+$/i.test(p)),
    locksTouched,
    baselineRev: ctx.session.currentRev,
    baseline,
  };
  savePlan(ctx.session.state.projectDir, plan);

  if (locksTouched.length > 0) {
    const texts = ctx.session.state.locks.filter((l) => locksTouched.includes(l.id)).map((l) => `${l.id}(${l.text})`);
    return {
      ok: false,
      error: {
        code: 'LOCK_VIOLATION',
        message: `变更触碰了 hard 锁定约束：${texts.join('; ')}`,
        fixHint: '先显式解锁该约束再提交变更',
      },
    };
  }

  return {
    ok: true,
    data: {
      planId,
      request: input.request,
      parts: plan.parts,
      baselineAtoms: Object.keys(baseline).length,
      baselineRev: plan.baselineRev,
      note: '计划已保存；调用 wish_apply_change 执行并对比改动范围',
    },
  };
}

async function applyChangeTool(input: { planId: string }, ctx: ToolContext): Promise<ToolResult> {
  const plan = loadPlan(ctx.session.state.projectDir, input.planId);
  if (!plan) {
    return { ok: false, error: { code: 'PLAN_NOT_FOUND', message: `找不到变更计划 ${input.planId}` } };
  }
  if (plan.parts.length === 0) {
    return {
      ok: false,
      error: {
        code: 'PLAN_EMPTY',
        message: '该变更计划没有目标器件清单，无法重生成',
        fixHint: '创建计划时传 parts，例如 wish_change({ request, parts: ["C8734"] })',
      },
    };
  }

  const gen = await genSchematic({ parts: plan.parts }, ctx);
  if (!gen.ok) return gen;

  const projPath = join(ctx.session.state.projectDir, 'build', 'proj.eprj3');
  const after = fingerprint(readFileSync(projPath, 'utf-8'));
  const diff = compareFingerprints(plan.baseline, after);

  const changedKeys = [...diff.added, ...diff.changed, ...diff.removed].slice(0, 20);

  return {
    ok: true,
    data: {
      planId: plan.id,
      rev: ctx.session.currentRev,
      unchanged: diff.unchanged.length,
      changed: diff.changed.length,
      added: diff.added.length,
      removed: diff.removed.length,
      changedKeys,
      // 未受影响区域的判定：所有"没被删掉"的旧图元，若内容一致即视为未受影响
      zeroDiffOnUntouched: diff.changed.length === 0,
      baselineAtoms: Object.keys(plan.baseline).length,
    },
  };
}

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

const empty: Record<string, never> = {};

export function createRegistry(): ToolRegistry {
  const reg = new ToolRegistry(guardEdaProject);

  // ----- A 路径：直接驱动嘉立创EDA 编辑器（模型可自主编排这几步） -----
  reg.register({
    name: 'eda_project',
    // 前置条件：编辑器必须已登录。未登录时 getUserInfo() 返回空对象，createProject 会抛出难懂的 uuid 错误。
    // 工具内部已提前判断并给出明确提示（见 workflow.ts 的 createProjectOrReuse）。
    title: '打开工程上下文',
    description:
      '在嘉立创EDA 编辑器里准备工程与原理图图页，返回 projectId/schematicName/pageName。后续 eda_place/eda_wiring 都依赖这个上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        boardName: { type: 'string', description: '板名，默认 BoardWish' },
        purpose: { type: 'string', description: '这块板要做什么（仅用于记录）' },
        fresh: { type: 'boolean', description: '是否用全新板名隔离图面（避免与历史内容叠加），默认 false' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { boardName?: string; purpose?: string; fresh?: boolean }, ctx: ToolContext) => edaProject(i, ctx),
  });

  reg.register({
    name: 'eda_check',
    title: '自查',
    description:
      '**轻量自查**（DRC + 元件重叠 + intent 对比）。\n\n⚠️ **完整检查请用 eda_review({scope:"sch"})** —— 它包含 ERC 全量诊断，覆盖这里的每一项，而且能发现单引脚网络/悬空网络等更多问题。\n\n这个工具留作快速单点核对；正常流程用 review 就够了，别两个都调（白费一步）。',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async (i: unknown, ctx: ToolContext) => edaCheck(i, ctx),
  });

  reg.register({
    name: 'eda_fab',
    title: '导出制造文件',
    description:
      '把 PCB 导出成可下单的制造文件：Gerber（制版）、BOM（物料）、PickAndPlace（贴片坐标）。全走官方 API，格式即嘉立创要求。\n\n**导出前有制造闸门**：官方 DRC 必须通过、板上不能有飞线，否则拒绝导出并返回 FAB_GATE_BLOCKED。被拦下时按 fixHint 修复后重新调用，**不要用 force 绕过**——强行导出的文件带 unverified 标记，不能下单。',
    inputSchema: {
      type: 'object',
      properties: {
        formats: {
          type: 'array',
          items: { type: 'string', enum: ['gerber', 'bom', 'pickplace', 'netlist'] },
          description: '要导出的类型，默认 gerber+bom+pickplace',
        },
        outDir: { type: 'string', description: '相对工程目录的输出目录，默认 build/fab' },
        force: { type: 'boolean', description: '跳过制造闸门强行导出（默认 false）。仅在用户明确要求"先出文件我自己检查"时使用，结果会带 unverified 标记' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { formats?: never; outDir?: string; force?: boolean }, ctx: ToolContext) => edaFab(i, ctx),
  });

  reg.register({
    name: 'eda_check_footprint',
    title: '封装体检（焊盘重叠）',
    description:
      '**放置前**检查器件的封装焊盘是否物理重叠。实测 15% 的器件焊盘比引脚间距还大（最严重重叠 93.6mil），放上板就是一大片短路。\n\n**支持批量**：传 lcscs:[...] 一次查多个，直接告诉你哪些可用、哪些要排除——比逐个查省步数。\n\n官方库封装改不了，但能提前发现、换料；已放上板的可用 eda_pcb_fix_pads 修。',
    inputSchema: {
      type: 'object',
      properties: {
        lcsc: { type: 'string', description: 'C 码，如 C1525（会自动查它的封装）' },
        lcscs: {
          type: 'array',
          items: { type: 'string' },
          description:
            '**批量体检**：一次传多个 C 码（最多 12 个），返回哪些可用、哪些焊盘重叠。比逐个查省很多步',
        },
        footprintUuid: { type: 'string', description: '也可以直接给封装 uuid' },
        libraryUuid: { type: 'string', description: '封装所属库 uuid（配合 footprintUuid）' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (
      i: { lcsc?: string; lcscs?: string[]; footprintUuid?: string; libraryUuid?: string },
      c: ToolContext,
    ): Promise<ToolResult> => edaCheckFootprint(i, c),
  });

  reg.register({
    name: 'eda_pcb_fix_pads',
    title: '修焊盘重叠',
    description:
      '把同一封装内**物理重叠**的焊盘缩小到不再重叠。实测有些封装焊盘比引脚 pitch 还大（39.4mil 焊盘 / 37.4mil pitch），相邻焊盘粘在一起导致飞线混乱、过孔短路、板子报废。只缩小不放大，最多缩到 60%。注意：这只改当前板，不改封装库。',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: '只计算不落盘，默认 false' },
        minScale: { type: 'number', description: '最小缩放比例，默认 0.6（最多缩到原尺寸 60%）' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { dryRun?: boolean; minScale?: number }, c: ToolContext): Promise<ToolResult> =>
      edaPcbFixPads(i, c),
  });

  reg.register({
    name: 'eda_pcb_sync',
    title: '原理图同步到 PCB',
    description:
      '把原理图的器件与网络导入 PCB（官方 importChanges）。自动处理文档就绪等待。返回导入前后元件数与板框状态。',
    inputSchema: {
      type: 'object',
      properties: {
        schematicUuid: { type: 'string', description: '指定原理图 uuid，默认用当前上下文' },
        resetTraces: { type: 'boolean', description: '先清掉 PCB 上的旧走线，默认 true（不清会不断叠加）' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { schematicUuid?: string; resetTraces?: boolean }, ctx: ToolContext) =>
      edaPcbSync(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_layout',
    title: 'PCB 自动布局',
    description:
      'PCB 布局。默认 grid 网格布局（按焊盘包围盒排布，保证不重叠）；engine:auto 走官方 autoLayout（实测不做间距优化，易重叠）。返回前后坐标与移动数。',
    inputSchema: {
      type: 'object',
      properties: {
          timeoutMs: { type: 'number', description: '预算毫秒，默认 300000' },
          engine: { type: 'string', enum: ['grid', 'auto', 'cluster'], description: 'grid=网格布局（默认，保证不重叠）；cluster=**按网络连接关系布局**（共享网络多的器件靠近，布通率更高）；auto=官方 autoLayout（不做间距优化）' },
          regulatorGroup: { type: 'boolean', description: '将 U1 与 C1、C2 组合布局' },
          gap: { type: 'number', description: '器件间距（mil），默认 60' },
        },
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { timeoutMs?: number; engine?: 'grid' | 'auto'; gap?: number }, ctx: ToolContext) =>
      edaPcbLayout(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_outline',
    title: 'PCB 板框',
    description:
      '在板框层(11)画矩形外形，支持圆角。没有板框时 Gerber 缺外形层无法下单、autoRouting 也会拒绝启动。返回回读的层 11 图元数（不只看 API 返回值）。',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', description: '宽（mil），如 800 = 20.32mm' },
        height: { type: 'number', description: '高（mil）' },
        x: { type: 'number', description: '左下角 X，默认 0' },
        y: { type: 'number', description: '左下角 Y，默认 0' },
        cornerRadius: { type: 'number', description: '圆角半径（mil），默认 0 直角' },
      },
      required: ['width', 'height'],
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { width: number; height: number; x?: number; y?: number; cornerRadius?: number }, ctx: ToolContext) =>
      edaPcbOutline(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_silkscreen',
    title: 'PCB 丝印',
    description:
      '给每个器件在丝印层标位号（放焊盘包围盒上方、不压焊盘），可选加板名标题。没有丝印的板没法装配——贴片不知道哪个料放哪、极性器件分不清方向。可重复调用（已存在的跳过）。',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { type: 'number', description: '丝印层，默认 3（顶层）；4 = 底层' },
        fontSize: { type: 'number', description: '字号 mil，默认 40' },
        title: { type: 'string', description: '板名/版本标题，可选' },
        gap: { type: 'number', description: '位号离器件包围盒的距离 mil，默认 25' },
        mirror: { type: 'boolean', description: '是否镜像（底层丝印需要），默认跟随 layer' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (
      i: { layer?: number; fontSize?: number; title?: string; gap?: number; mirror?: boolean },
      ctx: ToolContext,
    ) => edaPcbSilkscreen(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_pour',
    title: 'PCB 铺铜',
    description:
      '在板框范围内给指定网络铺铜（默认 GND 顶层）。GND 用铺铜连接比拉走线更标准：阻抗低、散热好、省走线通道。区域按板框内缩得出，铺完自动重建填充几何。',
    inputSchema: {
      type: 'object',
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '要铺的网络，默认 ["GND"]' },
        layers: { type: 'array', items: { type: 'number' }, description: '层号，默认 [1] 顶层；[1,2] 双面铺' },
        inset: { type: 'number', description: '相对板框内缩 mil，默认 20' },
        rebuild: { type: 'boolean', description: '铺完是否重建填充几何，默认 true' },
        replace: { type: 'boolean', description: '替换同网络同层的旧铺铜，默认 true（否则重复调用会叠加）' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (
      i: { nets?: string[]; layers?: number[]; inset?: number; rebuild?: boolean; replace?: boolean },
      ctx: ToolContext,
    ) =>
      edaPcbPour(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_rules',
    title: 'PCB 设计规则（线宽/间距/过孔）',
    description:
      '读取或切换 PCB 设计规则。DRC 按这里的规则检查。**要用细线工艺布线（Type-C、0.5mm pitch 等密引脚封装），必须先切到 fine，再布线**——只改布线参数不改规则，引擎按 6mil 布通、DRC 却按 10mil 报 DRC_PAD_TRACE。数值不得低于嘉立创工艺下限（线宽/间距 5mil，过孔外径 0.5mm 孔径 0.3mm）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get=读取当前规则（默认）；set=切换档位' },
        preset: {
          type: 'string',
          enum: ['standard', 'fine', 'ultrafine'],
          description: 'standard=10mil 线（默认）；fine=6/6mil 细线（密引脚推荐）；ultrafine=5/5mil 工艺下限（可能加钱）',
        },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { action?: 'get' | 'set'; preset?: keyof typeof RULE_PRESETS }, ctx: ToolContext) =>
      edaPcbRules(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_route',
    title: 'PCB 布线（飞线驱动）',
    description:
      'PCB 布线。**推荐 engine:"official"**（嘉立创官方极速引擎）：实测同一块板 4 秒布通 100%，而自研 A* 要 28 秒还会剩飞线。\n密引脚板（Type-C / 0.5mm pitch）必须配 engine:"official", rulesPreset:"fine"（6/6mil 细线工艺）——引擎和 DRC 用同一组数值才不会互相打架。\n\n自研 astar（网格寻路）留作兜底：\n**引脚密集（SOP/QFN 等 pitch < 50mil）必须用双面板**：传 layers:[1,2]，先用顶层布，布不通的自动换到基层并打两个过孔。单层在这种情况下物理上布不下（焊盘障碍带会盖住邻脚），硬布会画出穿越线导致短路。\n\n返回 complete 字段说明是否全部布通——false 说明这块板还不能制造。',
    inputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'string', enum: ['official', 'astar', 'lshape'], description: 'official（推荐，官方极速引擎）| astar（自研网格寻路，兜底）| lshape（旧 L 形）' },
        straightExits: { type:'boolean',description:'检查并修正焊盘斜出线，随后必须重新检查飞线及 DRC' },
        rulesPreset: { type: 'string', enum: ['standard', 'fine', 'ultrafine'], description: '仅 official 用：布线前把板子设计规则切到该工艺档。密引脚用 fine(6/6mil)' },
        style: { type: 'string', enum: ['L', 'straight'], description: 'lshape 引擎的形状；straight=直线' },
        layer: { type: 'number', description: '走线层，默认 1（顶层）' },
        widthMil: { type: 'number', description: '线宽 mil，默认 10' },
        gridStep: { type: 'number', description: 'A* 网格步长 mil，默认 10（越小越精细越慢）' },
        clearanceMil: { type: 'number', description: '最小间距 mil，默认 8' },
        skipNets: { type: 'array', items: { type: 'string' }, description: '跳过这些网络不布线（典型：GND 交给铺铜）' },
        maxTraces: { type: 'number', description: '最多处理多少条飞线，默认 60' },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description:
            '要布哪几层，默认 [layer] 即单层。**引脚密集时传 [1,2] 走双面板**：顶层布不通的自动换到底层并打过孔',
        },
        viaHoleMil: { type: 'number', description: '双面板过孔孔径 mil，默认 12' },
        viaDiaMil: { type: 'number', description: '双面板过孔外径 mil，默认 24' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (
      i: {
        style?: 'L' | 'straight';
        layer?: number;
        layers?: number[];
        viaHoleMil?: number;
        viaDiaMil?: number;
        widthMil?: number;
        maxTraces?: number;
        engine?: 'astar' | 'lshape' | 'official';
        rulesPreset?: 'standard' | 'fine' | 'ultrafine';
        gridStep?: number;
        clearanceMil?: number;
        skipNets?: string[];
        layers?: number[];
        viaHoleMil?: number;
        viaDiaMil?: number;
      },
      ctx: ToolContext,
    ) =>
      edaPcbRoute(i, ctx),
  });

  reg.register({
    name: 'eda_pcb_status',
    title: 'PCB 状态',
    description: '读 PCB 的元件、焊盘、板框、飞线数量，用于判断能否导出可下单文件。',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async (i: unknown, ctx: ToolContext) => edaPcbStatus(i, ctx),
  });

  reg.register({
    name: 'eda_remove',
    title: '删除器件',
    description:
      '按位号删除原理图器件，并清理其引脚所在导线（增量改版用）。返回剩余元件数与被释放的网络名。',
    inputSchema: {
      type: 'object',
      properties: {
        designators: { type: 'array', items: { type: 'string' }, description: '位号列表，如 ["U1","C2"]' },
        cleanWires: { type: 'boolean', description: '是否连带删除关联导线，默认 true' },
      },
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { designators?: string[]; cleanWires?: boolean }, ctx: ToolContext) =>
      edaRemove(i, ctx),
  });

  reg.register({
    name: 'eda_replace',
    title: '替换器件',
    description:
      '删旧放新并保留位号与坐标（如把 LDO 换成另一款）。原连线会被清理，需要重新 eda_wiring。',
    inputSchema: {
      type: 'object',
      properties: {
        designator: { type: 'string', description: '要替换的位号，如 U1' },
        newLcsc: { type: 'string', description: '新器件 C 码，如 C1234' },
      },
      required: ['designator', 'newLcsc'],
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { designator: string; newLcsc: string }, ctx: ToolContext) =>
      edaReplace(i, ctx),
  });

  reg.register({
    name: 'eda_review',
    title: '设计审查（ERC/DRC/DFM）',
    description:
      '一次跑完三类确定性审查：原理图 ERC（悬空引脚/单引脚网络/电气冲突）、PCB DRC（间距/线宽/板边）、嘉立创 DFM（工艺能力）。返回 mustFix 清单，为空才算通过。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['sch', 'pcb', 'all'], description: '审查范围，默认 all' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { scope?: 'sch' | 'pcb' | 'all' }, ctx: ToolContext) => edaReview(i, ctx),
  });

  reg.register({
    name: 'eda_find_substitute',
    title: '找同规格替代件',
    description:
      '给定一个 C 码，找同类别同规格（如 100nF 0402）的其他料。用于「用户点名的料换不成」时自己找等效件，而不是停下来问人。LED/IC/MCU 这类会拒绝——换型号改变功能。',
    inputSchema: {
      type: 'object',
      properties: {
        lcsc: { type: 'string', description: '原器件 C 码，如 C1525' },
        limit: { type: 'number', description: '最多返回几个，默认 8' },
      },
      required: ['lcsc'],
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { lcsc?: string; limit?: number }, _ctx: ToolContext): Promise<ToolResult> => {
      const code = (i.lcsc ?? '').trim().toUpperCase();
      if (!/^C\d+$/.test(code)) {
        return { ok: false, error: { code: 'INVALID_LCSC', message: '需要形如 C1234 的 C 码' } };
      }
      const r = findSubstitutes(code, i.limit ?? 8);
      const data = {
        ...r,
        hint:
          r.candidates.length > 0
            ? `可换用 ${r.candidates[0]!.lcsc}（${r.candidates[0]!.spec ?? '同规格'}）——先确认它能在 eda_search 里查到再用 eda_replace`
            : r.warnings[0] ?? '没有可替换件',
      };
      return { ok: true, data };
    },
  });

  reg.register({
    name: 'eda_search',
    title: '搜索器件',
    description:
      '按关键词在官方综合库搜索器件，返回真实 C 码。放元件前必须先搜，不要凭记忆编 C 码。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '关键词，如 LDO 3.3V / MLCC 100nF 0603 / MCU / 具体型号' },
        limit: { type: 'number', description: '返回条数，默认 12' },
      },
      required: ['keyword'],
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { keyword: string; limit?: number }, ctx: ToolContext) => edaSearch(i, ctx),
  });

  reg.register({
    name: 'eda_place',
    title: '放置元件',
    description:
      '按 LCSC C 码从官方综合库取器件并放到画布上，自动写入位号，返回真实引脚（编号/名称/坐标/朝向）。必须先 eda_project。',
    inputSchema: {
      type: 'object',
      properties: {
        lcsc: { type: 'string', description: 'C 码，如 C5446' },
        x: { type: 'number', description: '画布 X（0.01inch），默认 120' },
        y: { type: 'number', description: '画布 Y，默认 520' },
        designator: { type: 'string', description: '指定位号，如 U1；不填则自动编号' },
        showName: { type: 'boolean', description: '是否显示器件名（默认隐藏，避免长名字堆叠）' },
      },
      required: ['lcsc'],
    },
    idempotent: false,
    implemented: true,
    handler: async (
      i: { lcsc: string; x?: number; y?: number; designator?: string; showName?: boolean },
      ctx: ToolContext,
    ) => edaPlace(i, ctx),
  });

  reg.register({
    name: 'eda_wiring',
    title: '连线',
    description:
      '按网络表连线：每个引脚出 20 单位短线并在末端放网络标签（同名自动连通）。引脚用 "位号.引脚号" 引用，如 U1.1。',
    inputSchema: {
      type: 'object',
      properties: {
        nets: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, pins: { type: 'array', items: { type: 'string' } } },
            required: ['name', 'pins'],
          },
          description: '网络列表',
        },
        powerSymbols: { type: 'boolean', description: '是否给电源/地额外放符号，默认 true' },
      },
    },
    idempotent: false,
    implemented: true,
    // 刻意不设 required：模型偶尔会把参数包成转义字符串或 __raw，
    // 由 handler 里的 coerceNets 做宽松解析，schema 层不要提前拦。
    handler: async (i: unknown, ctx: ToolContext) => edaWiring(i as never, ctx),
  });

  reg.register({
    name: 'eda_inspect',
    title: '回读图面',
    description: '回读当前原理图里的元件位号、导线组数、网络名，用于确认操作真的生效',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async (i: unknown, ctx: ToolContext) => edaInspect(i, ctx),
  });

  reg.register({
    name: 'eda_snapshot',
    title: '导出原理图 PNG',
    description: '把当前原理图导出成 PNG 存到工程目录，用于目视检查布局是否重叠',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工程目录的路径，默认 build/schematic.png' },
        width: { type: 'number', description: '像素宽，默认 1600' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { path?: string; width?: number }, ctx: ToolContext) => edaSnapshot(i, ctx),
  });

  reg.register({
    name: 'wish_spec_new',
    title: '生成规格',
    description: '接收结构化规格（LLM 产出或用户直接给出），并记录为当前工程的需求基线',
    inputSchema: { type: 'object', properties: { spec: { type: 'object' } } },
    idempotent: true,
    implemented: true,
    handler: async (i: { spec?: unknown }) => specNew(i),
  });

  reg.register({
    name: 'wish_spec_validate',
    title: '校验规格',
    description: '检查规格的可度量性（指标必须有容差、推断值必须给依据）',
    inputSchema: { type: 'object', properties: { spec: { type: 'object' } }, required: ['spec'] },
    idempotent: true,
    implemented: true,
    handler: async (i: { spec: unknown }) => specValidate(i),
  });

  reg.register({
    name: 'wish_select',
    title: '器件选型',
    description: '硬约束剪枝 → 兼容性判定 → 帕累托前沿，输出三档方案与被淘汰理由',
    inputSchema: {
      type: 'object',
      properties: {
        slot: { type: 'string' },
        candidates: { type: 'array', items: { type: 'object' } },
        requirement: { type: 'object' },
      },
      required: ['slot', 'candidates', 'requirement'],
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { slot: string; candidates: PartCandidate[]; requirement: SlotRequirement }) => selectTool(i),
  });

  reg.register({
    name: 'wish_select_reweight',
    title: '重算选型',
    description: '在已选候选集上按新权重重算（不重新生成设计）',
    inputSchema: { type: 'object', properties: { slot: { type: 'string' } }, required: ['slot'] },
    idempotent: true,
    implemented: false,
    handler: async () => ({ ok: true, data: null }),
  });

  reg.register({
    name: 'wish_gen_schematic',
    title: '生成原理图',
    description: '把设计编译成 eprj3 原理图图元；给 parts 时从嘉立创官方库拉取真实符号',
    inputSchema: {
      type: 'object',
      properties: {
        parts: { type: 'array', items: { type: 'string' }, description: 'C 码列表，如 ["C8734"]' },
        nets: {
          type: 'array',
          items: { type: 'object' },
          description: '网络方案 [{name, pins:["U1.1","C1.2"]}]；给了才画连线',
        },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: unknown, ctx) => genSchematic(i, ctx),
  });

  reg.register({
    name: 'wish_gen_pcb',
    title: '生成 PCB',
    description: '从原理图内嵌封装摊板：板框 + 层定义 + 焊盘 + 网格布局',
    inputSchema: {
      type: 'object',
      properties: {
        widthMm: { type: 'number' },
        heightMm: { type: 'number' },
        columns: { type: 'number' },
      },
    },
    idempotent: true,
    implemented: true,
    handler: async (i: { widthMm?: number; heightMm?: number; columns?: number }, ctx) => generatePcb(ctx, i),
  });

  reg.register({
    name: 'wish_verify',
    title: '校验设计',
    description: '六层门禁：schema / erc / sch / pcb / fab / metrics',
    inputSchema: { type: 'object', properties: { layers: { type: 'array', items: { type: 'string' } } } },
    idempotent: true,
    implemented: true,
    handler: async (i: { layers?: string[] }, ctx) => verifyTool(i, ctx),
  });

  reg.register({
    name: 'wish_change',
    title: '增量改版',
    description: '记录变更意图与基线指纹，与 hard 锁定约束求交，产出可执行的变更计划',
    inputSchema: {
      type: 'object',
      properties: { request: { type: 'string' }, parts: { type: 'array', items: { type: 'string' } } },
      required: ['request'],
    },
    idempotent: false,
    implemented: true,
    handler: async (i: { request: string; parts?: string[] }, ctx) => changeTool(i, ctx),
  });

  reg.register({
    name: 'wish_apply_change',
    title: '应用改版',
    description: '执行变更计划并对比改动范围，判定未受影响区域是否零变化',
    inputSchema: { type: 'object', properties: { planId: { type: 'string' } }, required: ['planId'] },
    idempotent: false,
    implemented: true,
    handler: async (i: { planId: string }, ctx) => applyChangeTool(i, ctx),
  });

  reg.register({
    name: 'wish_absorb',
    title: '吸收人工改动',
    description: '用 ticket 差异定位用户在 EDA 里的手改，并转为 soft lock',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    idempotent: false,
    implemented: true,
    handler: async (i: { path: string }, ctx) => absorbTool(i, ctx),
  });

  reg.register({
    name: 'wish_export',
    title: '导出产物',
    description: '写出产物包与 MANIFEST（含 SHA256 与复现命令）',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async (i: unknown, ctx) => exportTool(i, ctx),
  });

  reg.register({
    name: 'wish_render',
    title: '渲染预览',
    description: '把原理图/PCB 渲染成 SVG',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['sch', 'pcb'] } }, required: ['kind'] },
    idempotent: true,
    implemented: false,
    handler: async () => ({ ok: true, data: null }),
  });

  return reg;
}

export type { ProductSpec };
export { empty };
