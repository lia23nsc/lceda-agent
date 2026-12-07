/**
 * PCB emitter：板框与焊盘。
 *
 * 单位：**mil**（与 FOOTPRINT 一致，与 SCH 的 0.01inch 差 10 倍）。
 *
 * 分两层文档：
 *  · BOARD  —— 板框（BOARD 图元的 path）
 *  · PCB    —— 层定义 + 焊盘（META.board 指回 BOARD 文档）
 */

import type { DocWriter } from '../../lib/eprj3/doc.ts';
import { stableId } from '../../lib/eprj3/ids.ts';

/** mm → mil */
export function mmToMil(mm: number): number {
  return Math.round((mm / 0.0254) * 1e4) / 1e4;
}

export type LayerDef = {
  code: number;
  type: string;
  name: string;
};

/** 双层板的标准层集（顺序即叠层顺序） */
export const TWO_LAYER_STACK: LayerDef[] = [
  { code: 1, type: 'TOP', name: 'TopLayer' },
  { code: 2, type: 'BOTTOM', name: 'BottomLayer' },
  { code: 3, type: 'TOP_SILK', name: 'TopSilkLayer' },
  { code: 4, type: 'BOT_SILK', name: 'BottomSilkLayer' },
  { code: 5, type: 'TOP_SOLDER_MASK', name: 'TopSolderMaskLayer' },
  { code: 6, type: 'BOT_SOLDER_MASK', name: 'BottomSolderMaskLayer' },
  { code: 7, type: 'TOP_PASTE_MASK', name: 'TopPasteMaskLayer' },
  { code: 8, type: 'BOT_PASTE_MASK', name: 'BottomPasteMaskLayer' },
  { code: 10, type: 'OUTLINE', name: 'BoardOutline' },
  { code: 11, type: 'MULTI', name: 'Multi-Layer' },
];

export type PadPlacement = {
  /** 焊盘号 */
  num: string;
  /** 焊盘中心（mil，PCB 绝对坐标） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 焊盘形状 */
  padType: 'ELLIPSE' | 'RECT';
  layerId: number;
  /** 所属网络名（可为空） */
  netName?: string;
};

/** 写 BOARD 文档：只承载 META（板框图元属于 PCB 文档） */
export function emitBoard(
  doc: DocWriter,
  opts: { title: string; widthMm: number; heightMm: number },
): { boardDocUuid: string; widthMil: number; heightMil: number } {
  doc.meta({ title: opts.title, zIndex: 0 });

  const w = mmToMil(opts.widthMm);
  const h = mmToMil(opts.heightMm);

  return { boardDocUuid: doc.uuid, widthMil: w, heightMil: h };
}

/** 板框图元：BOARD 类型只允许出现在 PCB / FOOTPRINT 文档中 */
export function emitBoardOutline(
  doc: DocWriter,
  opts: { widthMil: number; heightMil: number },
): void {
  const { widthMil: w, heightMil: h } = opts;
  doc.atom('BOARD', 'board1', {
    path: [
      ['L', 0, 0],
      ['L', w, 0],
      ['L', w, h],
      ['L', 0, h],
      ['L', 0, 0],
    ],
  });
}

/** 写 PCB 文档：层定义 + 焊盘 */
export function emitPcb(
  doc: DocWriter,
  opts: {
    boardUuid: string;
    title: string;
    layers?: LayerDef[];
    pads: PadPlacement[];
  },
): { layerCount: number; padCount: number } {
  const layers = opts.layers ?? TWO_LAYER_STACK;

  doc.meta({
    board: opts.boardUuid,
    parent: '',
    title: opts.title,
    source: '',
    zIndex: 0,
  });

  doc.canvas({
    originX: 0,
    originY: 0,
    unit: 'mm',
    gridXSize: 10,
    gridYSize: 10,
    snapXSize: 1,
    snapYSize: 1,
    altSnapXSize: 0.1,
    altSnapYSize: 0.1,
    gridType: 'NONE',
    multiGridType: 'NONE',
    multiGridRatio: 10,
    highlightValue: 0.5,
    layerBrightness: 'NORMAL',
  });

  let z = 1;
  for (const l of layers) {
    doc.atom('LAYER', JSON.stringify(['LAYER', l.code]), {
      layerType: l.type,
      layerName: l.name,
      use: true,
      show: true,
      locked: false,
      activeColor: '',
      activateTransparency: 0,
      inactiveColor: '',
      inactiveTransparency: 0.5,
    });
  }

  for (const [i, pad] of opts.pads.entries()) {
    doc.atom('PAD', stableId(`pcbpad/${i}/${pad.num}/${pad.x}/${pad.y}`), {
      partitionId: '',
      groupId: '0',
      netName: pad.netName ?? '',
      layerId: pad.layerId,
      num: pad.num,
      centerX: pad.x,
      centerY: pad.y,
      padAngle: 0,
      hole: { holeType: 'ROUND', width: 0, height: 0 },
      defaultPad: { padType: pad.padType, width: pad.width, height: pad.height },
      specialPad: [],
      padOffsetX: 0,
      padOffsetY: 0,
      relativeAngle: 0,
      plated: false,
      padType: 'NORMAL',
      topSolderExpansion: null,
      bottomSolderExpansion: null,
      topPasteExpansion: null,
      bottomPasteExpansion: null,
      connectMode: null,
      spokeSpace: null,
      spokeWidth: null,
      spokeAngle: null,
      padLen: 0,
      locked: false,
      zIndex: z++,
    });
  }

  return { layerCount: layers.length, padCount: opts.pads.length };
}
