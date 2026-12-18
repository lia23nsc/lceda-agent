/**
 * 本地器件库：已构建过的三件套（`library/parts/<C码>.part.eprj3`）。
 *
 * 存在的意义：
 *  · 第三层"工程内冻结"之外的**本地沉淀**——用过的器件不必再联网；
 *  · 网络被限流/断网时仍能出图（实测官方接口会返回 403）；
 *  · 与工程内嵌的东西是同一份产物，拼接即可，不引入第二套格式。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseRecords } from '../eprj3/record.ts';

import { enabled } from './data-policy.ts';
const DEFAULT_DIR = resolve(import.meta.dirname, '../../../library/parts');

export type LocalPin = {
  number: string;
  name: string;
  /** 电气类型（INPUT/OUTPUT/POWER/GROUND/BIDIRECTIONAL/PASSIVE…） */
  type: string;
  /** 相对符号原点的坐标（0.01inch） */
  x: number;
  y: number;
};

export type LocalPart = {
  lcsc: string;
  /** 三件套的完整记录流文本 */
  text: string;
  symbolUuid: string;
  partId: string;
  footprintUuid: string;
  deviceUuid: string;
  title: string;
  package: string;
  /** 符号引脚（含电气类型），用于生成连线 */
  pins: LocalPin[];
};

export function localPartPath(code: string, dir = DEFAULT_DIR): string {
  return join(dir, `${code.toUpperCase()}.part.eprj3`);
}

export function hasLocalPart(code: string, dir = DEFAULT_DIR): boolean {
  if (resolve(dir) === DEFAULT_DIR && !enabled('local-parts')) return false;
  return existsSync(localPartPath(code, dir));
}

/** 读取本地器件库里的三件套；不存在返回 null */
export function readLocalPart(code: string, dir = DEFAULT_DIR): LocalPart | null {
  if (resolve(dir) === DEFAULT_DIR && !enabled('local-parts')) return null;
  const p = localPartPath(code, dir);
  if (!existsSync(p)) return null;

  const text = readFileSync(p, 'utf-8');
  let symbolUuid = '';
  let partId = '';
  let footprintUuid = '';
  let deviceUuid = '';
  let title = '';
  let packageName = '';
  let currentDoc = '';
  let currentUuid = '';

  // 引脚与其伴随 ATTR（名称/编号/类型）分开收集
  const pinsById = new Map<string, { x: number; y: number; number: string; name: string; type: string }>();
  const attrByParent = new Map<string, Record<string, string>>();

  for (const rec of parseRecords(text)) {
    if (rec.head.type === 'DOCHEAD') {
      const h = rec.payload as { docType?: string; uuid?: string };
      currentDoc = String(h.docType ?? '').toUpperCase();
      currentUuid = String(h.uuid ?? '');
      if (currentDoc === 'SYMBOL') symbolUuid = currentUuid;
      if (currentDoc === 'FOOTPRINT') footprintUuid = currentUuid;
      if (currentDoc === 'DEVICE') deviceUuid = currentUuid;
      continue;
    }
    if (currentDoc === 'SYMBOL' && rec.head.type === 'PART') {
      partId = String(rec.head.id ?? '');
      const payload = rec.payload as { title?: string };
      title = title || String(payload.title ?? '').replace(/\.1$/, '');
    }
    if (currentDoc === 'FOOTPRINT' && rec.head.type === 'META') {
      const payload = rec.payload as { title?: string };
      packageName = String(payload.title ?? '');
    }
    if (currentDoc === 'SYMBOL' && rec.head.type === 'PIN' && rec.head.id) {
      const p = rec.payload as { x?: number; y?: number };
      pinsById.set(rec.head.id, {
        x: Number(p.x ?? 0),
        y: Number(p.y ?? 0),
        number: '',
        name: '',
        type: 'UNDEFINED',
      });
    }
    if (currentDoc === 'SYMBOL' && rec.head.type === 'ATTR') {
      const p = rec.payload as { parentId?: string; key?: string; value?: string };
      if (p.parentId && p.key) {
        const m = attrByParent.get(p.parentId) ?? {};
        m[p.key] = String(p.value ?? '');
        attrByParent.set(p.parentId, m);
      }
    }
  }

  // 把 ATTR 回填到引脚
  for (const [id, pin] of pinsById) {
    const attrs = attrByParent.get(id);
    if (!attrs) continue;
    pin.number = attrs['Pin Number'] ?? pin.number;
    pin.name = attrs['Pin Name'] ?? pin.name;
    pin.type = attrs['Pin Type'] ?? pin.type;
  }

  const pins: LocalPin[] = [...pinsById.values()]
    .filter((p) => p.number)
    .map((p) => ({ number: p.number, name: p.name, type: p.type, x: p.x, y: p.y }));

  if (!symbolUuid || !partId) return null;
  return {
    lcsc: code.toUpperCase(),
    text,
    symbolUuid,
    partId,
    footprintUuid,
    deviceUuid,
    title,
    package: packageName,
    pins,
  };
}

/** 列出本地库中已有的器件 */
export function listLocalParts(dir = DEFAULT_DIR): string[] {
  if (resolve(dir) === DEFAULT_DIR && !enabled('local-parts')) return [];
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.part.eprj3'))
    .map((f) => f.replace('.part.eprj3', ''))
    .sort();
}

export { DEFAULT_DIR as LOCAL_LIBRARY_DIR };
