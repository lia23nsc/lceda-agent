/**
 * eprj3 记录流：每行 `{外层}||{内层}|`
 *
 * 外层：{ type, id?, ticket }  —— 最终一致性框架用
 * 内层：原子数据（key-value），删除时为 ""
 *
 * 关键语义（源自官方 SKILL.md 与 easyeda-pro-file-format）：
 *  - 只追加，不原地修改；
 *  - 同一 (文档, 归一化 id) 的多行，ticket 大者胜；ticket 相同则比较文档头 client，字典序【大者胜】；
 *  - 删除一条原子 = 追加一行且内层为空串；
 *  - 删除一个文档 = {"type":"DELETE_DOC"}||{"isDelete":true}；META 绝不可发空串。
 */

export const RECORD_SEPARATOR = '||';

/** 单例原子：id 直接用类型名，外层不写 id */
export const SINGLETON_TYPES = new Set([
  'META',
  'CANVAS',
  'BOARD',
  'ACTIVE_LAYER',
  'PREFERENCE',
  'PANELIZE',
  'RULE_TEMPLATE',
  'D3_ATTRIBUTE',
  'UNIVERSAL',
  'NG_SETTING',
]);

export type OuterHead = {
  type: string;
  id?: string;
  ticket: number;
};

/** 一条尚未序列化的记录 */
export type RecordSpec = {
  type: string;
  /** 单例类型可省略 */
  id?: string;
  payload: unknown;
};

export function isSingleton(type: string): boolean {
  return SINGLETON_TYPES.has(type);
}

/**
 * 序列化单行为 `{外层}||{内层}|`。
 * 内层为空串时表示删除（保留 `||` 之后为空，即 `...}||`）。
 */
export function serializeRecord(head: OuterHead, payload: unknown): string {
  const outer: OuterHead = { type: head.type };
  if (head.id !== undefined) outer.id = head.id;
  outer.ticket = head.ticket;

  const outerJson = JSON.stringify(outer);
  const innerJson = payload === '' ? '' : JSON.stringify(payload);
  return `${outerJson}${RECORD_SEPARATOR}${innerJson}|`;
}

/** 反序列化单行；返回 null 表示该行不是合法记录（空行等） */
export function parseRecord(line: string): { head: OuterHead; payload: unknown } | null {
  const trimmed = line.replace(/\r$/, '');
  if (!trimmed.trim()) return null;
  // 去掉行尾记录终止符 `|`
  const body = trimmed.endsWith('|') ? trimmed.slice(0, -1) : trimmed;
  const idx = body.indexOf(RECORD_SEPARATOR);
  if (idx < 0) throw new Error(`记录缺少 ${RECORD_SEPARATOR} 分隔符：${trimmed.slice(0, 80)}…`);
  const outerRaw = body.slice(0, idx);
  const innerRaw = body.slice(idx + RECORD_SEPARATOR.length);
  const head = JSON.parse(outerRaw) as OuterHead;
  if (!head || typeof head.type !== 'string' || typeof head.ticket !== 'number') {
    throw new Error(`记录外层非法：${outerRaw.slice(0, 120)}`);
  }
  const payload = innerRaw === '' ? '' : JSON.parse(innerRaw);
  return { head, payload };
}

/** 解析整份文本为记录数组 */
export function parseRecords(text: string): Array<{ head: OuterHead; payload: unknown }> {
  const out: Array<{ head: OuterHead; payload: unknown }> = [];
  for (const line of text.split('\n')) {
    const rec = parseRecord(line);
    if (rec) out.push(rec);
  }
  return out;
}

/**
 * ticket 分配器：单调递增逻辑时钟。
 * 起始值可配置（追加到既有工程时应从「该工程已有最大 ticket + 1」开始）。
 */
export class TicketClock {
  private current: number;

  constructor(start = 0) {
    this.current = start;
  }

  next(): number {
    this.current += 1;
    return this.current;
  }

  /** 读到既有工程的最大 ticket 时对齐 */
  observe(ticket: number): void {
    if (ticket > this.current) this.current = ticket;
  }

  peek(): number {
    return this.current;
  }
}
