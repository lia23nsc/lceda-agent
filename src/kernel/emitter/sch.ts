/**
 * 原理图 emitter：Design IR 的器件/网络 -> eprj3 的 SYMBOL + SCH_PAGE 图元。
 *
 * 关键约束（全部来自官方规范，踩过就知道会丢数据）：
 *  - 器件必须内嵌 SYMBOL / FOOTPRINT / DEVICE 三件套，否则重开工程时绑定丢失；
 *  - COMPONENT 与 ATTR 同生命周期：写 COMPONENT 必须一并写它的 ATTR；
 *  - 导线 LINE 必须通过 lineGroup 指向 WIRE / BUS，悬空会被解码器【静默丢弃】；
 *  - PIN 的 name/number/type 不在 PIN 行上，而在 parentId 指回它的 ATTR 行上；
 *  - PIN 的文件 rotation 与模型值相差 +180（写读两条腿都做，往返自洽）。
 */

import type { DocWriter } from '../../lib/eprj3/doc.ts';
import { Key, stableId } from '../../lib/eprj3/ids.ts';
import { mmToUnit } from '../../ir/units.ts';

export type PinType =
  | 'UNDEFINED'
  | 'INPUT'
  | 'OUTPUT'
  | 'BIDIRECTIONAL'
  | 'POWER'
  | 'GROUND'
  | 'OPEN_COLLECTOR'
  | 'OPEN_EMITTER'
  | 'PASSIVE'
  | 'HIZ';

export type PinDef = {
  /** 引脚号，必须与封装焊盘号一致 */
  number: string;
  /** 引脚名，如 VCC / GND / IO0 */
  name: string;
  type: PinType;
  /** 连接点坐标（mm，符号局部坐标，原点为符号锚点；Y 向上为正） */
  x: number;
  y: number;
  /** 引脚朝向：0=向右伸出，90=向上，180=向左，270=向下 */
  modelRotation: 0 | 90 | 180 | 270;
  /** 引脚长度（mm） */
  length?: number;
};

export type SymbolDef = {
  /** 稳定的语义键，决定所有图元 id */
  key: string;
  title: string;
  description: string;
  pins: PinDef[];
  /** 本体矩形（mm，符号局部坐标） */
  body: { x1: number; y1: number; x2: number; y2: number };
};

/** 引脚图形在文件里的 rotation = 模型角度 + 180（归一化到 [0,360)） */
function fileRotation(model: 0 | 90 | 180 | 270): number {
  return (model + 180) % 360;
}

const DEFAULT_STYLE = {
  strokeColor: null,
  strokeStyle: null,
  fillColor: null,
  strokeWidth: null,
  fillStyle: null,
};

export type EmittedSymbol = {
  symbolUuid: string;
  partId: string;
  /** 引脚号 -> 连接点（mm，符号局部坐标） */
  pinAnchors: Map<string, { x: number; y: number }>;
};

/**
 * 写出一个 SYMBOL 文档（含 PART / PIN / ATTR / 本体矩形）。
 * 调用前需已写 DOCHEAD。
 */
export function emitSymbol(
  doc: DocWriter,
  sym: SymbolDef,
  symbolUuid: string,
  projectId: string,
): EmittedSymbol {
  const partId = stableId(Key.doc(projectId, 'SYMBOL', `${sym.key}/part`));

  doc.meta({
    title: sym.title,
    description: sym.description,
    tags: [],
    source: '',
    docType: 'SYMBOL',
  });

  doc.canvas({ originX: 0, originY: 0 });

  doc.atom('PART', partId, { title: `${sym.title}.1` });

  // 本体
  const b = sym.body;
  doc.atom('RECT', stableId(Key.doc(projectId, 'SYMBOL', `${sym.key}/body`)), {
    locked: false,
    zIndex: 1,
    dotX1: mmToUnit(b.x1),
    dotY1: mmToUnit(b.y1),
    dotX2: mmToUnit(b.x2),
    dotY2: mmToUnit(b.y2),
    radiusX: 0,
    radiusY: 0,
    rotation: 0,
    ...DEFAULT_STYLE,
  });

  const pinAnchors = new Map<string, { x: number; y: number }>();

  sym.pins.forEach((pin, i) => {
    const pinId = stableId(Key.pin(sym.key, pin.number));
    doc.atom('PIN', pinId, {
      locked: false,
      zIndex: 2 + i,
      display: true,
      x: mmToUnit(pin.x),
      y: mmToUnit(pin.y),
      length: mmToUnit(pin.length ?? 2.54),
      rotation: fileRotation(pin.modelRotation),
      color: null,
      pinShape: 'NONE',
    });

    // 引脚的名称/编号/类型挂在伴随 ATTR 上，parentId 指回 PIN
    const attrBase = {
      parentId: pinId,
      keyVisible: true,
      valueVisible: true,
      rotation: 0,
      color: null,
      fillColor: null,
      fontFamily: null,
      fontSize: null,
      underline: false,
      italic: false,
      fontWeight: null,
      align: 'LEFT_BOTTOM',
      zIndex: 10 + i * 3,
    };
    doc.atom('ATTR', stableId(Key.attr(pinId, 'Pin Number')), {
      ...attrBase,
      key: 'Pin Number',
      value: pin.number,
      x: mmToUnit(pin.x),
      y: mmToUnit(pin.y),
    });
    doc.atom('ATTR', stableId(Key.attr(pinId, 'Pin Name')), {
      ...attrBase,
      key: 'Pin Name',
      value: pin.name,
      x: mmToUnit(pin.x),
      y: mmToUnit(pin.y),
      zIndex: 11 + i * 3,
    });
    doc.atom('ATTR', stableId(Key.attr(pinId, 'Pin Type')), {
      ...attrBase,
      key: 'Pin Type',
      value: pin.type,
      x: mmToUnit(pin.x),
      y: mmToUnit(pin.y),
      zIndex: 12 + i * 3,
    });

    pinAnchors.set(pin.number, { x: pin.x, y: pin.y });
  });

  return { symbolUuid, partId, pinAnchors };
}

/** 图页上元件实例的摆放信息 */
export type Placement = {
  refdes: string;
  x: number; // mm，图页坐标
  y: number; // mm
  rotation?: 0 | 90 | 180 | 270;
  mirror?: boolean;
};

/**
 * 在 SCH_PAGE 上写出一个元件实例。
 * COMPONENT.attrs 的 6 个固定键必须是【逐键 JSON 字符串】。
 */
export function emitComponent(
  doc: DocWriter,
  sheetKey: string,
  partId: string,
  symbolUuid: string,
  symbolName: string,
  plc: Placement,
  options: { footprintName?: string; footprintUuid?: string; deviceUuid?: string } = {},
): string {
  const compId = stableId(Key.component(sheetKey, plc.refdes));
  const ref = (uuid: string, name: string) => JSON.stringify({ uuid, name, source: '' });

  doc.atom('COMPONENT', compId, {
    zIndex: 5,
    partId,
    x: mmToUnit(plc.x),
    y: mmToUnit(plc.y),
    rotation: plc.rotation ?? 0,
    isMirror: plc.mirror ?? false,
    attrs: {
      // uuid 必须指向工程内真实存在的文档，否则校验器判 REF_DANGLING；
      // 没有对应文档时留空字符串（合法，表示未绑定）。
      DeviceName: ref(options.deviceUuid ?? '', options.deviceUuid ? symbolName : ''),
      Devices: JSON.stringify([]),
      FootprintName: ref(options.footprintUuid ?? '', options.footprintName ?? ''),
      Footprints: JSON.stringify([]),
      SymbolName: ref(symbolUuid, symbolName),
      Symbols: JSON.stringify([]),
    },
  });

  // 位号 ATTR（与 COMPONENT 同生命周期）
  const attrBase = {
    parentId: compId,
    keyVisible: true,
    valueVisible: true,
    rotation: 0,
    color: null,
    fillColor: null,
    fontFamily: null,
    fontSize: null,
    underline: false,
    italic: false,
    fontWeight: null,
    align: 'LEFT_BOTTOM',
  };
  doc.atom('ATTR', stableId(Key.attr(compId, 'Designator')), {
    ...attrBase,
    key: 'Designator',
    value: plc.refdes,
    x: mmToUnit(plc.x),
    y: mmToUnit(plc.y + 3.5),
    zIndex: 6,
  });

  return compId;
}

/**
 * 画一根导线（WIRE 组 + 若干 LINE）。
 * LINE.lineGroup 必须指向 WIRE 的 id，否则会被解码器丢弃。
 */
export function emitWire(
  doc: DocWriter,
  sheetKey: string,
  netName: string,
  index: number,
  points: Array<{ x: number; y: number }>,
): string {
  if (points.length < 2) throw new Error(`导线 ${netName}#${index} 至少需要 2 个点`);
  const wireId = stableId(Key.wire(sheetKey, netName, index));

  doc.atom('WIRE', wireId, { locked: false, zIndex: 1 });

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    doc.atom('LINE', stableId(Key.line(wireId, i)), {
      lineGroup: wireId,
      startX: mmToUnit(a.x),
      startY: mmToUnit(a.y),
      endX: mmToUnit(b.x),
      endY: mmToUnit(b.y),
      ...DEFAULT_STYLE,
    });
  }

  // 网络名：作为 WIRE 的伴随 ATTR 标出，便于人工阅读与后续网表提取
  doc.atom('ATTR', stableId(Key.attr(wireId, 'NET')), {
    parentId: wireId,
    key: 'NET',
    value: netName,
    keyVisible: false,
    valueVisible: true,
    rotation: 0,
    color: null,
    fillColor: null,
    fontFamily: null,
    fontSize: null,
    underline: false,
    italic: false,
    fontWeight: null,
    align: 'LEFT_BOTTOM',
    x: mmToUnit(points[0]!.x),
    y: mmToUnit(points[0]!.y),
    zIndex: 3,
  });

  return wireId;
}
