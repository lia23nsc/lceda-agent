/**
 * 导入前自检：把"编辑器能不能认"的已知条件编成可执行检查。
 *
 * 背景：校验器 `ok:true` 只证明**格式合法**，不证明**编辑器能打开**。
 * 第一次实测打开时，工程能进去但元件全显示为空壳，日志说「符号属性有误」——
 * 根因是文档 uuid 用了 16 位而真实工程是 32 位。
 *
 * 所以这里把"从实测中学到的硬约束"固化成检查项，每次导出都跑一遍。
 */

import { parseRecords } from './record.ts';

export type PrecheckIssue = {
  level: 'fatal' | 'warn';
  code: string;
  message: string;
  hint?: string;
};

export type PrecheckResult = {
  ok: boolean;
  issues: PrecheckIssue[];
  stats: {
    documents: number;
    atoms: number;
    symbols: number;
    footprints: number;
    devices: number;
    components: number;
    unresolvedRefs: number;
  };
};

const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;

/** 对一份 eprj3 记录流做导入前自检 */
export function precheckForImport(text: string): PrecheckResult {
  const issues: PrecheckIssue[] = [];
  const docUuids = new Set<string>();
  const docTypes = new Map<string, string>();
  const symbolUuidsWithPart = new Set<string>();
  const allDocUuids: string[] = [];

  let documents = 0;
  let atoms = 0;
  let symbols = 0;
  let footprints = 0;
  let devices = 0;
  let components = 0;

  type Comp = { id: string; attrs: Record<string, string> };
  const comps: Comp[] = [];

  let curDoc = '';
  let curType = '';
  let curUuid = '';

  for (const rec of parseRecords(text)) {
    if (rec.head.type === 'DOCHEAD') {
      const h = rec.payload as { docType?: string; uuid?: string; client?: string };
      documents++;
      curType = String(h.docType ?? '').toUpperCase();
      curUuid = String(h.uuid ?? '');
      docUuids.add(curUuid);
      docTypes.set(curUuid, curType);
      allDocUuids.push(curUuid);

      // ① 文档 uuid 必须是 32 位（实测 16 位会导致元件空壳）
      if (!HEX32.test(curUuid)) {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_UUID_LENGTH',
          message: `${curType} 文档 uuid 是 ${curUuid.length} 位，编辑器要求 32 位（实际值 ${curUuid}）`,
          hint: '用 stableUuid() 生成文档 uuid；图元 id 仍用 16 位',
        });
      }
      // ② client 必须是 16 位
      const client = String(h.client ?? '');
      if (!HEX16.test(client)) {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_CLIENT_LENGTH',
          message: `${curType} 文档 client 是 ${client.length} 位，应为 16 位`,
        });
      }

      if (curType === 'SYMBOL') symbols++;
      if (curType === 'FOOTPRINT') footprints++;
      if (curType === 'DEVICE') devices++;
      continue;
    }

    if (curDoc !== curUuid) curDoc = curUuid;
    if (rec.payload === '') continue;
    atoms++;

    // ③ SYMBOL 文档必须有 PART 行
    if (curType === 'SYMBOL' && rec.head.type === 'PART') {
      symbolUuidsWithPart.add(curUuid);
    }

    // ④ 收集 COMPONENT 的库引用
    if (curType === 'SCH_PAGE' && rec.head.type === 'COMPONENT') {
      components++;
      const payload = rec.payload as { attrs?: Record<string, string> };
      comps.push({ id: rec.head.id ?? '?', attrs: payload.attrs ?? {} });
    }
  }

  // 引用解析
  let unresolvedRefs = 0;
  const expectType: Record<string, string> = {
    SymbolName: 'SYMBOL',
    FootprintName: 'FOOTPRINT',
    DeviceName: 'DEVICE',
  };

  for (const c of comps) {
    for (const [key, wantType] of Object.entries(expectType)) {
      const raw = c.attrs[key];
      if (!raw) {
        issues.push({
          level: 'warn',
          code: 'PRECHECK_ATTR_MISSING',
          message: `COMPONENT ${c.id} 缺少 attrs.${key}`,
        });
        continue;
      }
      let ref: { uuid?: string } = {};
      try {
        ref = JSON.parse(raw) as { uuid?: string };
      } catch {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_ATTR_NOT_JSON',
          message: `COMPONENT ${c.id} 的 attrs.${key} 不是 JSON 字符串`,
        });
        unresolvedRefs++;
        continue;
      }
      const uuid = ref.uuid ?? '';
      if (!uuid) {
        // 允许为空（表示未绑定），但要提醒
        issues.push({
          level: 'warn',
          code: 'PRECHECK_REF_EMPTY',
          message: `COMPONENT ${c.id} 的 ${key} 为空 uuid（未绑定库文档）`,
          hint: '若期望元件显示为实体而非空壳，需要内嵌对应文档',
        });
        continue;
      }
      if (!HEX32.test(uuid)) {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_REF_UUID_LENGTH',
          message: `COMPONENT ${c.id} 的 ${key} uuid 是 ${uuid.length} 位，应为 32 位`,
        });
        unresolvedRefs++;
        continue;
      }
      if (!docUuids.has(uuid)) {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_REF_DANGLING',
          message: `COMPONENT ${c.id} 的 ${key} 指向 ${uuid}，但工程内没有该文档`,
          hint: '编辑器会把这类元件显示为空壳并报「符号属性有误」',
        });
        unresolvedRefs++;
        continue;
      }
      const actual = docTypes.get(uuid);
      if (actual && wantType && actual !== wantType) {
        issues.push({
          level: 'fatal',
          code: 'PRECHECK_REF_WRONG_TYPE',
          message: `COMPONENT ${c.id} 的 ${key} 指向 ${actual} 文档，期望 ${wantType}`,
        });
        unresolvedRefs++;
      }
    }
  }

  // ⑤ 每个 SYMBOL 都要有 PART
  for (const [uuid, type] of docTypes) {
    if (type === 'SYMBOL' && !symbolUuidsWithPart.has(uuid)) {
      issues.push({
        level: 'fatal',
        code: 'PRECHECK_SYMBOL_NO_PART',
        message: `SYMBOL 文档 ${uuid} 没有 PART 行，元件无法实例化`,
      });
    }
  }

  const fatal = issues.filter((i) => i.level === 'fatal').length;
  return {
    ok: fatal === 0,
    issues,
    stats: { documents, atoms, symbols, footprints, devices, components, unresolvedRefs },
  };
}
