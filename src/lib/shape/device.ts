/**
 * DEVICE 文档 emitter：把符号与封装绑成一个可用的"器件"。
 *
 * eprj3 里器件是三元组：
 *   SYMBOL（图形）  +  FOOTPRINT（焊盘）  +  DEVICE（绑定关系 + 参数）
 *
 * DEVICE 的关键字段是 `source`，格式 `symbolUuid|footprintUuid`——
 * 原理图里的 COMPONENT 通过它把"图形"和"实物"连起来。
 * 少写这个，工程重开时器件会退化成空壳。
 */

import type { DocWriter } from '../eprj3/doc.ts';
import type { PartMeta } from '../partlib/types.ts';

export type DeviceSource = {
  /** 器件唯一键（建议 C 码） */
  key: string;
  /** 器件名（通常等于型号） */
  title: string;
  symbolUuid: string;
  footprintUuid: string;
  meta: PartMeta;
  /** 额外参数（Value / Tolerance / 额定电压 …） */
  parameters?: Record<string, string>;
};

export type EmittedDeviceInfo = {
  deviceUuid: string;
  attributeCount: number;
};

const CLASS_LABEL: Record<string, string> = {
  Basic: '基础库',
  Extended: '扩展库',
  Unknown: '',
};

export function emitDevice(doc: DocWriter, src: DeviceSource): EmittedDeviceInfo {
  const attributes: Record<string, string> = {
    'Supplier Part': src.meta.lcsc,
    'Manufacturer Part': src.meta.mpn,
    ...(src.meta.manufacturer ? { Manufacturer: src.meta.manufacturer } : {}),
    ...(src.meta.package ? { 'Supplier Footprint': src.meta.package } : {}),
    ...(CLASS_LABEL[src.meta.partClass] ? { 'JLCPCB Part Class': CLASS_LABEL[src.meta.partClass]! } : {}),
    ...(src.meta.datasheetUrl ? { Datasheet: src.meta.datasheetUrl } : {}),
    'Add into BOM': 'yes',
    'Convert to PCB': 'yes',
    ...(src.parameters ?? {}),
  };

  doc.meta({
    title: src.title,
    tags: [],
    images: [],
    source: `${src.symbolUuid}|${src.footprintUuid}`,
    attributes,
  });

  return { deviceUuid: doc.uuid, attributeCount: Object.keys(attributes).length };
}
