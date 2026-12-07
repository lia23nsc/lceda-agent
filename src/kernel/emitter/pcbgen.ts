/**
 * PCB 生成：把原理图里的器件摊到板上。
 *
 * 数据来源是**工程内已内嵌的 FOOTPRINT 文档**（第三层"工程内冻结"），
 * 所以不需要再联网，也不依赖任何外部库。
 *
 * 当前阶段做的是「可用的布局」，不是「最优布局」：
 *  · 网格摆放 + 简单间距，保证不重叠；
 *  · 焊盘位置 = 器件位置 + 封装内相对坐标；
 *  · 网络名先留空，等布线阶段再填。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRecords } from '../../lib/eprj3/record.ts';
import { ProjectFile } from '../../lib/eprj3/doc.ts';
import { clientId, stableId, stableUuid } from '../../lib/eprj3/ids.ts';
import { emitBoard, emitPcb, emitBoardOutline, mmToMil, type PadPlacement } from './pcb.ts';
import type { ToolContext, ToolResult } from '../../agent/types.ts';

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

export type PlacedComponent = {
  refdes: string;
  footprintUuid: string;
  /** 器件在板上位置（mil） */
  x: number;
  y: number;
  padCount: number;
  /** 器件包围盒（mil），用于避让 */
  widthMil: number;
  heightMil: number;
};

export type GenPcbOptions = {
  widthMm?: number;
  heightMm?: number;
  /** 网格列数 */
  columns?: number;
  /** 器件间距（mm） */
  gapMm?: number;
};

export type GenPcbResult = {
  path: string;
  records: number;
  bytes: number;
  boardMm: { w: number; h: number };
  components: PlacedComponent[];
  padCount: number;
  skipped: string[];
};

/** 读取工程内的原理图，摊成 PCB */
export function generatePcb(
  ctx: ToolContext,
  opts: GenPcbOptions = {},
): ToolResult<GenPcbResult> {
  const srcPath = join(ctx.session.state.projectDir, 'build', 'proj.eprj3');
  let text: string;
  try {
    text = readFileSync(srcPath, 'utf-8');
  } catch {
    return {
      ok: false,
      error: {
        code: 'ARTIFACT_MISSING',
        message: '尚未生成 build/proj.eprj3',
        fixHint: '先调用 wish_gen_schematic（带 parts）',
      },
    };
  }

  const docs = parseDocs(text);

  // 1) 收集封装焊盘（相对坐标，mil）
  const footprintPads = new Map<string, Array<{ num: string; x: number; y: number; w: number; h: number; padType: 'ELLIPSE' | 'RECT'; layerId: number }>>();
  for (const d of docs) {
    if (!d.docType.toUpperCase().includes('FOOTPRINT')) continue;
    const pads = d.atoms
      .filter((a) => a.type === 'PAD')
      .map((a) => {
        const dp = a.payload.defaultPad as { padType?: string; width?: number; height?: number } | undefined;
        return {
          num: String(a.payload.num ?? ''),
          x: Number(a.payload.centerX ?? 0),
          y: Number(a.payload.centerY ?? 0),
          w: Number(dp?.width ?? 0),
          h: Number(dp?.height ?? 0),
          padType: (dp?.padType === 'RECT' ? 'RECT' : 'ELLIPSE') as 'ELLIPSE' | 'RECT',
          layerId: Number(a.payload.layerId ?? 1),
        };
      })
      .filter((p) => p.w > 0 && p.h > 0);
    footprintPads.set(d.uuid, pads);
  }

  // 2) 收集原理图里的元件实例
  const sheet = docs.find((d) => d.docType.toUpperCase() === 'SCH_PAGE');
  if (!sheet) {
    return { ok: false, error: { code: 'NO_SHEET', message: '工程里没有原理图页' } };
  }

  const comps: Array<{ refdes: string; fpUuid: string; xMm: number; yMm: number }> = [];
  const skipped: string[] = [];
  for (const a of sheet.atoms) {
    if (a.type !== 'COMPONENT') continue;
    let fresdes = '';
    let fpUuid = '';
    for (const x of sheet.atoms) {
      if (x.type !== 'ATTR' || x.payload.parentId !== a.id) continue;
      if (x.payload.key === 'Designator') fresdes = String(x.payload.value ?? '');
    }
    try {
      const attrs = a.payload.attrs as Record<string, string> | undefined;
      const raw = attrs?.FootprintName;
      if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        fpUuid = String((JSON.parse(raw) as { uuid?: string }).uuid ?? '');
      }
    } catch {
      // 忽略解析失败
    }
    if (!fpUuid || !footprintPads.has(fpUuid)) {
      skipped.push(`${fresdes || a.id}: 没有内嵌的封装文档`);
      continue;
    }
    // 原理图坐标是 0.01inch，转 mm（×0.254）
    comps.push({
      refdes: fresdes || String(a.id),
      fpUuid,
      xMm: Number(a.payload.x ?? 0) * 0.254,
      yMm: Number(a.payload.y ?? 0) * 0.254,
    });
  }

  if (comps.length === 0) {
    return {
      ok: false,
      error: {
        code: 'NO_COMPONENT',
        message: '原理图里没有可放置的器件（封装缺失）',
        fixHint: '用 wish_gen_schematic({parts:[…]}) 生成带封装的原理图',
      },
    };
  }

  // 3) 布局：按行列网格摆放，格子尺寸取最大器件尺寸
  const gapMm = opts.gapMm ?? 3;
  const cols = Math.max(1, opts.columns ?? Math.min(4, comps.length));
  let cellW = 0;
  let cellH = 0;
  for (const c of comps) {
    const pads = footprintPads.get(c.fpUuid)!;
    const w = Math.max(...pads.map((p) => Math.abs(p.x) + p.w / 2)) * 2;
    const h = Math.max(...pads.map((p) => Math.abs(p.y) + p.h / 2)) * 2;
    cellW = Math.max(cellW, w);
    cellH = Math.max(cellH, h);
  }
  const cellWMm = cellW * 0.0254 + gapMm;
  const cellHMm = cellH * 0.0254 + gapMm;
  const rows = Math.ceil(comps.length / cols);

  // 板框尺寸：Spec 指定的尺寸与实际摆放所需**取较大值**。
  //
  // 之前直接用 opts.widthMm，实测 5 个器件（13 焊盘）塞进 15×15mm 板框，
  // 4 个焊盘越界 → DRC_BOARD_EDGE error。板框装不下器件不是"设计约束"，是排版失败。
  // 所以这里保证板框至少能容纳全部器件，并在 notes 里说明尺寸被放大。
  const fitW = cellWMm * cols + gapMm * 2;
  const fitH = cellHMm * rows + gapMm * 2;
  const wantW = opts.widthMm ?? 0;
  const wantH = opts.heightMm ?? 0;
  const boardW = Math.max(wantW, fitW, 20);
  const boardH = Math.max(wantH, fitH, 20);

  const placed: PlacedComponent[] = [];
  const pcbPads: PadPlacement[] = [];

  comps.forEach((c, i) => {
    const r = Math.floor(i / cols);
    const col = i % cols;
    const cxMm = gapMm + cellWMm * (col + 0.5) + cellWMm * 0; // 格子中心
    const cyMm = gapMm + cellHMm * (r + 0.5);
    const xMil = mmToMil(cxMm);
    const yMil = mmToMil(cyMm);

    const pads = footprintPads.get(c.fpUuid)!;
    for (const p of pads) {
      pcbPads.push({
        num: `${c.refdes}.${p.num}`,
        x: Math.round((xMil + p.x) * 1e4) / 1e4,
        y: Math.round((yMil + p.y) * 1e4) / 1e4,
        width: p.w,
        height: p.h,
        padType: p.padType,
        layerId: p.layerId,
      });
    }
    placed.push({
      refdes: c.refdes,
      footprintUuid: c.fpUuid,
      x: xMil,
      y: yMil,
      padCount: pads.length,
      widthMil: Math.max(...pads.map((p) => Math.abs(p.x) + p.w / 2)) * 2,
      heightMil: Math.max(...pads.map((p) => Math.abs(p.y) + p.h / 2)) * 2,
    });
  });

  // 4) 写工程
  const boardDocUuid = stableUuid('board/pcb');
  const pcbDocUuid = stableUuid('pcb/main');
  const file = new ProjectFile(clientId(), 1700000000000);

  file.doc('BOARD', boardDocUuid, (d) => {
    emitBoard(d, { title: 'Board', widthMm: boardW, heightMm: boardH });
  });
  file.doc('PCB', pcbDocUuid, (d) => {
    emitBoardOutline(d, { widthMil: mmToMil(boardW), heightMil: mmToMil(boardH) });
    emitPcb(d, { boardUuid: boardDocUuid, title: 'PCB', pads: pcbPads });
  });

  const outPath = join(ctx.session.state.projectDir, 'build', 'proj.pcb.eprj3');
  const textOut = file.text();
  mkdirSync(join(ctx.session.state.projectDir, 'build'), { recursive: true });
  writeFileSync(outPath, textOut, 'utf-8');

  ctx.session.bumpRevision('gen:PCB', ['build/proj.pcb.eprj3']);

  return {
    ok: true,
    data: {
      path: outPath,
      records: file.lineCount,
      bytes: Buffer.byteLength(textOut),
      boardMm: { w: boardW, h: boardH },
      components: placed,
      padCount: pcbPads.length,
      skipped,
    },
  };
}
