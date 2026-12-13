/**
 * 会话（工程上下文）与工具注册表。
 *
 * 会话是磁盘上的真实目录，随时可关闭重开——这是"改版/审计/回滚"能成立的前提。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SnapshotStore, type DiffResult, type SnapshotMeta } from './snapshot.ts';
import type { JsonSchema, Lock, SessionState, ToolContext, ToolResult, ToolSpec } from './types.ts';

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

const SESSION_FILE = '.wish/session.json';

export class Session {
  readonly state: SessionState;
  /** 自动保存：每次产生修订即提交快照，用户可随时回滚 */
  readonly snapshots: SnapshotStore;
  private readonly logFn: (m: string) => void;

  private constructor(state: SessionState, logFn?: (m: string) => void) {
    this.state = state;
    this.snapshots = new SnapshotStore(state.projectDir);
    this.logFn = logFn ?? (() => {});
  }

  static create(projectDir: string, opts: { online?: boolean; log?: (m: string) => void } = {}): Session {
    const dir = resolve(projectDir);
    mkdirSync(join(dir, '.wish'), { recursive: true });
    const state: SessionState = {
      projectDir: dir,
      spec: null,
      specFrozen: false,
      design: null,
      locks: [],
      artifacts: [],
      revisions: [],
      online: opts.online ?? true,
    };
    const s = new Session(state, opts.log);
    s.save();
    s.snapshots.commit('init: 创建工程');
    return s;
  }

  static open(projectDir: string, log?: (m: string) => void): Session {
    const dir = resolve(projectDir);
    const file = join(dir, SESSION_FILE);
    if (!existsSync(file)) throw new Error(`不是 wish 工程目录（缺少 ${SESSION_FILE}）：${dir}`);
    const state = JSON.parse(readFileSync(file, 'utf-8')) as SessionState;
    return new Session(state, log);
  }

  static openOrCreate(projectDir: string, log?: (m: string) => void): Session {
    const file = join(resolve(projectDir), SESSION_FILE);
    return existsSync(file) ? Session.open(projectDir, log) : Session.create(projectDir, { log });
  }

  save(): void {
    const file = join(this.state.projectDir, SESSION_FILE);
    mkdirSync(join(this.state.projectDir, '.wish'), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(this.state, null, 2), 'utf-8');
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  log(message: string): void {
    this.logFn(message);
  }

  /** 给工具用的上下文 */
  context(): ToolContext {
    return { session: this, log: (m) => this.log(m) };
  }

  addLock(lock: Lock): void {
    if (this.state.locks.some((l) => l.id === lock.id)) {
      throw new Error(`锁定约束 id 重复：${lock.id}`);
    }
    this.state.locks.push(lock);
    this.save();
  }

  removeLock(id: string): boolean {
    const before = this.state.locks.length;
    this.state.locks = this.state.locks.filter((l) => l.id !== id);
    this.save();
    return this.state.locks.length < before;
  }

  /** 变更集触碰 hard lock 时直接拒绝——这是"保留已锁定约束"的执行点 */
  assertNoHardLockTouched(touchedIds: string[]): void {
    const violated = this.state.locks.filter(
      (l) => l.strength === 'hard' && touchedIds.includes(l.id),
    );
    if (violated.length > 0) {
      throw new Error(
        `变更触碰了 hard 锁定约束：${violated.map((v) => `${v.id}(${v.text})`).join('; ')}。` +
          `需先显式解锁再改。`,
      );
    }
  }

  bumpRevision(reason: string, artifacts: string[]): number {
    const rev = (this.state.revisions.at(-1)?.rev ?? 0) + 1;
    this.state.revisions.push({ rev, at: new Date().toISOString(), reason, artifacts });
    this.save();
    // 自动保存：失败只记日志，不影响主流程
    try {
      this.snapshots.commit(`rev${rev}: ${reason}`);
    } catch (err) {
      this.logFn(`[snapshot] 自动保存失败：${(err as Error).message}`);
    }
    return rev;
  }

  /** 列出全部快照（旧的在前） */
  listSnapshots(): SnapshotMeta[] {
    return this.snapshots.list();
  }

  /** 回滚到指定修订；返回恢复/删除的文件数 */
  restoreTo(rev: number): { restored: number; removed: number } {
    const r = this.snapshots.restore(rev);
    // 快照已恢复，内存状态需要重新读盘
    const file = join(this.state.projectDir, SESSION_FILE);
    if (existsSync(file)) {
      const fresh = JSON.parse(readFileSync(file, 'utf-8')) as SessionState;
      Object.assign(this.state, fresh);
    }
    return r;
  }

  diffSnapshots(a: number, b: number): DiffResult {
    return this.snapshots.diff(a, b);
  }

  get currentRev(): number {
    return this.state.revisions.at(-1)?.rev ?? 0;
  }
}

// ---------------------------------------------------------------------------
// 入参校验（极简 JSON Schema 子集）
// ---------------------------------------------------------------------------

export function validateInput(schema: JsonSchema, input: unknown): string[] {
  return validateAt(schema, input, '');
}

function pathLabel(path: string): string {
  return path || '入参';
}

function childPath(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function indexPath(path: string, index: number): string {
  return `${path}[${index}]`;
}

function validateAt(schema: JsonSchema, input: unknown, path: string): string[] {
  const errs: string[] = [];
  if (schema.type === 'object') {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return [`${pathLabel(path)} 必须是对象，实际是 ${input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input}`];
    }
    const obj = input as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        errs.push(`缺少必填参数 ${childPath(path, key)}`);
      }
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        errs.push(...validateAt(sub, obj[key], childPath(path, key)));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties ?? {}, key)) {
          errs.push(`不允许额外字段 ${childPath(path, key)}`);
        }
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(input)) {
      errs.push(`${pathLabel(path)} 类型应为 array，实际 ${input === null ? 'null' : typeof input}`);
    } else if (schema.items) {
      for (let index = 0; index < input.length; index++) {
        errs.push(...validateAt(schema.items, input[index], indexPath(path, index)));
      }
    }
  } else if (schema.type) {
    const actual = input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input;
    if (actual !== schema.type) errs.push(`${pathLabel(path)} 类型应为 ${schema.type}，实际 ${actual}`);
    if (schema.type === 'number' && typeof input === 'number' && !Number.isFinite(input)) {
      errs.push(`${pathLabel(path)} 必须是有限数字`);
    }
  }
  if (schema.enum && !schema.enum.some((candidate) => Object.is(candidate, input))) {
    errs.push(`${pathLabel(path)} 取值必须是 ${schema.enum.map(String).join(' | ')}`);
  }
  return errs;
}

// ---------------------------------------------------------------------------
// 工具注册表
// ---------------------------------------------------------------------------

export class ToolRegistry {
  private readonly tools = new Map<string, ToolSpec>();
  private readonly beforeCall?: (name: string, ctx: ToolContext) => Promise<ToolResult | undefined>;

  constructor(beforeCall?: (name: string, ctx: ToolContext) => Promise<ToolResult | undefined>) {
    this.beforeCall = beforeCall;
  }

  register<I, O>(spec: ToolSpec<I, O>): this {
    if (this.tools.has(spec.name)) throw new Error(`工具名重复：${spec.name}`);
    this.tools.set(spec.name, spec as unknown as ToolSpec);
    return this;
  }

  get(name: string): ToolSpec | undefined {
    return this.tools.get(name);
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 对外（MCP / LLM）暴露的工具描述 */
  describe(): Array<{ name: string; title: string; description: string; inputSchema: JsonSchema }> {
    return this.list().map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  /**
   * 执行工具。所有失败都收敛成 ToolResult，不向调用方抛异常——
   * 这样 LLM/宿主永远能拿到结构化的错误码，而不是一段堆栈。
   */
  async call(name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const spec = this.tools.get(name);
    if (!spec) {
      return { ok: false, error: { code: 'TOOL_NOT_FOUND', message: `没有名为 ${name} 的工具` } };
    }
    if (!spec.implemented) {
      return {
        ok: false,
        error: {
          code: 'TOOL_NOT_IMPLEMENTED',
          message: `工具 ${name} 尚未实现`,
          fixHint: '该工具已注册并出现在接口清单中，但内核能力未就绪',
        },
      };
    }
    const inputErrors = validateInput(spec.inputSchema, input);
    if (inputErrors.length > 0) {
      return {
        ok: false,
        error: { code: 'INVALID_INPUT', message: inputErrors.join('; '), fixHint: '检查参数结构' },
      };
    }
    try {
      const refused = await this.beforeCall?.(name, ctx);
      if (refused) return refused;
      return await spec.handler(input, ctx);
    } catch (err) {
      return {
        ok: false,
        error: { code: 'TOOL_THREW', message: (err as Error).message },
      };
    }
  }
}

export function sha256File(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}
