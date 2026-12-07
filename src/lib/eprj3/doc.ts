/**
 * 文档构建器：负责 DOCHEAD / META / CANVAS 的固定顺序与 ticket 分配。
 *
 * 生成顺序（官方 SKILL.md 规定）：
 *   1. DOCHEAD  —— 固定 ticket 1
 *   2. META     —— 文档必备（缺了校验器会报 COMPANION_MISSING）
 *   3. CANVAS   —— 仅有画布的文档类型才有（SCH_PAGE/SYMBOL/PCB/FOOTPRINT/PANEL/...），固定 ticket 1
 *   4. 其他原子 —— ticket 从 2 起递增
 */

import { serializeRecord, TicketClock } from './record.ts';
import { assertHex16, assertUuidLike, stableUuid, HEX16 } from './ids.ts';

export type DocType =
  | 'SCH'
  | 'SCH_PAGE'
  | 'SYMBOL'
  | 'PCB'
  | 'FOOTPRINT'
  | 'DEVICE'
  | 'BOARD'
  | 'CONFIG'
  | 'SIMULATION'
  | 'SIMULATION_SCH';

/** 有 CANVAS 的文档类型 */
export const HAS_CANVAS: ReadonlySet<DocType> = new Set<DocType>([
  'SCH_PAGE',
  'SYMBOL',
  'SIMULATION',
  'PCB',
  'FOOTPRINT',
]);

export type DocHeader = {
  docType: DocType;
  uuid: string;
  client: string;
  updateTime: number;
  version: string;
};

/** 单个文档的写入器 */
export class DocWriter {
  private readonly clock: TicketClock;
  private readonly out: string[];
  private written = false;
  readonly docType: DocType;
  readonly uuid: string;
  readonly client: string;

  constructor(
    docType: DocType,
    uuid: string,
    client: string,
    sink: string[],
    startTicket = 1,
  ) {
    this.docType = docType;
    // 文档 uuid 统一补齐成 32 位：真实工程的 DOCHEAD uuid 是 32 位，
    // 用 16 位时编辑器能打开工程但找不到被引用的符号文档（元件显示为空壳）。
    this.uuid = HEX16.test(uuid) ? stableUuid(uuid) : assertUuidLike('文档 uuid', uuid);
    if (this.uuid.length !== 32 || !/^[0-9a-f]{32}$/.test(this.uuid)) {
      throw new TypeError(`文档 uuid 补齐后仍非法：${this.uuid}`);
    }
    this.client = assertHex16('文档 client', client);
    this.clock = new TicketClock(startTicket - 1);
    this.out = sink;
  }

  /** 写 DOCHEAD；每个文档必须且只能调用一次 */
  head(updateTime?: number): this {
    if (this.written) throw new Error(`文档 ${this.uuid} 已写过 DOCHEAD`);
    this.written = true;
    const ts = updateTime ?? Date.now();
    const payload: DocHeader = {
      docType: this.docType,
      client: this.client,
      uuid: this.uuid,
      updateTime: ts,
      version: String(ts),
    };
    this.out.push(serializeRecord({ type: 'DOCHEAD', ticket: this.clock.next() }, payload));
    return this;
  }

  /**
   * META：文档级元信息，必备。
   * 虽然 META 在语义上是单例，但官方校验器要求「除 DOCHEAD/DELETE_DOC/EDIT_HEAD 外每条原子都必须有 id」，
   * 所以这里固定写 id="META"（文档内唯一）。
   */
  meta(payload: Record<string, unknown>): this {
    this.assertHeadFirst();
    this.out.push(serializeRecord({ type: 'META', id: 'META', ticket: this.clock.next() }, payload));
    return this;
  }

  /** CANVAS：仅含画布的文档类型可用 */
  canvas(payload: Record<string, unknown>): this {
    this.assertHeadFirst();
    if (!HAS_CANVAS.has(this.docType)) {
      throw new Error(`文档类型 ${this.docType} 没有 CANVAS，不要添加`);
    }
    this.out.push(
      serializeRecord({ type: 'CANVAS', id: 'CANVAS', ticket: this.clock.next() }, payload),
    );
    return this;
  }

  /**
   * 写一个原子图元。
   * @param id 图元 id；单例类型（META/CANVAS 等）由框架处理，其余必须是文档内唯一 id
   */
  atom(type: string, id: string | undefined, payload: unknown): this {
    this.assertHeadFirst();
    this.out.push(serializeRecord({ type, ...(id !== undefined ? { id } : {}), ticket: this.clock.next() }, payload));
    return this;
  }

  private assertHeadFirst(): void {
    if (!this.written) throw new Error(`文档 ${this.uuid} 必须先写 DOCHEAD`);
  }
}

/** 一个工程文件（可含多份文档，按写入顺序拼接） */
export class ProjectFile {
  private readonly lines: string[] = [];
  readonly client: string;
  /** 固定时间戳；不给则用 Date.now()。用于「同 seed 重放字节一致」 */
  private readonly fixedTime?: number;

  constructor(client: string, fixedTime?: number) {
    this.client = assertHex16('client', client);
    this.fixedTime = fixedTime;
  }

  doc(docType: DocType, uuid: string, build: (d: DocWriter) => void, startTicket = 1): this {
    const w = new DocWriter(docType, uuid, this.client, this.lines, startTicket);
    w.head(this.fixedTime);
    build(w);
    return this;
  }

  /** 追加已存在的原始记录行（用于增量改版时保留未受影响区域） */
  appendRaw(line: string): this {
    this.lines.push(line);
    return this;
  }

  /** 输出完整文本；每行以 `|` 结尾，行末 LF */
  text(): string {
    return this.lines.join('\n') + '\n';
  }

  get lineCount(): number {
    return this.lines.length;
  }
}
