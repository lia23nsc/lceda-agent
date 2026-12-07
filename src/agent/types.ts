/**
 * Agent 框架核心类型。
 *
 * 三条设计约束（贯穿全部框架代码）：
 *  1. **工具必须幂等、结构化**：返回 `ToolResult`，不返回自然语言。宿主/LLM 负责表达，工具负责事实。
 *  2. **每个工具调用都留痕**：`Step` 记录入参、结果、耗时、诊断——这是"可审计"的最小单位。
 *  3. **框架不依赖 LLM**：没有模型也要能跑确定性流水线（CI、批量、离线）。
 */

import type { Diagnostic } from '../lib/eprj3/validate.ts';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 极简 JSON Schema 子集，够 MCP 与本地校验用 */
export type JsonSchema = {
  type?: 'object' | 'string' | 'number' | 'boolean' | 'array' | 'null';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  default?: unknown;
  additionalProperties?: boolean;
};

export type ToolError = {
  code: string;
  message: string;
  fixHint?: string;
};

export type ToolResult<T = unknown> =
  | { ok: true; data: T; diagnostics?: Diagnostic[] }
  | { ok: false; error: ToolError; diagnostics?: Diagnostic[] };

/**
 * 会话句柄：工具通过它访问工程状态与受控操作（保存、加锁、打版本）。
 * 用结构类型而不是 import Session 类，避免 types ↔ session 循环依赖。
 */
export type SessionHandle = {
  state: SessionState;
  save(): void;
  addLock(lock: Lock): void;
  removeLock(id: string): boolean;
  bumpRevision(reason: string, artifacts: string[]): number;
  assertNoHardLockTouched(touchedIds: string[]): void;
  log(message: string): void;
  context(): ToolContext;
};

export type ToolContext = {
  session: SessionHandle;
  log: (message: string) => void;
};

export type ToolSpec<I = unknown, O = unknown> = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** 幂等：同样入参可安全重放（决定能否自动重试） */
  idempotent: boolean;
  /** 是否已实现；未实现的工具在 list 里可见但 call 会明确拒绝 */
  implemented: boolean;
  handler: (input: I, ctx: ToolContext) => Promise<ToolResult<O>>;
};

// ---------------------------------------------------------------------------
// 会话状态（一份工程的运行时上下文）
// ---------------------------------------------------------------------------

export type Revision = {
  rev: number;
  at: string;
  reason: string;
  /** 该版本产生的产物路径 */
  artifacts: string[];
};

export type SessionState = {
  /** 工程根目录 */
  projectDir: string;
  /** 需求基线；未冻结前可变 */
  spec: unknown | null;
  specFrozen: boolean;
  /** 设计中间表示（当前为占位，后续接 Design IR） */
  design: unknown | null;
  /** 锁定约束 */
  locks: Lock[];
  /** 产物清单 */
  artifacts: Artifact[];
  /** 修订历史 */
  revisions: Revision[];
  /** 是否允许联网（价格/器件数据） */
  online: boolean;
};

export type Lock = {
  id: string;
  text: string;
  strength: 'hard' | 'soft' | 'derived';
  /** 由谁设置：用户手改 / 需求推导 / 规则 */
  source: 'user' | 'spec' | 'rule';
};

export type Artifact = {
  path: string;
  kind: 'eda-project' | 'bom' | 'fab' | 'evidence' | 'report';
  sha256: string;
  bytes: number;
  verified: Array<{ checker: string; ok: boolean; detail?: string }>;
};

// ---------------------------------------------------------------------------
// 步骤与运行结果
// ---------------------------------------------------------------------------

export type Step = {
  index: number;
  tool: string;
  input: unknown;
  result: ToolResult;
  ms: number;
  at: string;
};

export type RunResult = {
  ok: boolean;
  steps: Step[];
  /** 失败时停在哪一步 */
  failedAt?: string;
  summary: string;
};

// ---------------------------------------------------------------------------
// LLM 抽象（可插拔；没有它也能跑确定性流水线）
// ---------------------------------------------------------------------------

/** 一次工具调用（OpenAI / DeepSeek 兼容协议里的 tool_call） */
export type LlmToolCall = {
  /** 模型给出的调用 id，回填工具结果时必须带上 */
  id: string;
  name: string;
  input: unknown;
};

/**
 * 消息协议：与 OpenAI / DeepSeek 的 chat 协议对齐。
 * 工具结果必须以 role:'tool' 回填——否则模型看不到执行结果，会不停重复调用同一个工具。
 */
export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export type LlmFinishReason = 'stop' | 'tool_calls' | 'length' | 'unknown';

export type LlmResponse = {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: LlmFinishReason;
  /** token 用量（若提供方返回） */
  usage?: { promptTokens: number; completionTokens: number };
};

export type LlmProvider = {
  readonly id: string;
  complete(messages: LlmMessage[], tools: ToolSpec[]): Promise<LlmResponse>;
};

/** 无模型时的默认实现：调用即明确失败，避免静默降级 */
export class NoLlmProvider implements LlmProvider {
  readonly id = 'none';
  async complete(): Promise<LlmResponse> {
    throw new Error(
      '未配置 LLM：设置环境变量 DEEPSEEK_API_KEY，或改用确定性流水线（wish run）。' +
        '确定性流水线不花 token，但只能吃结构化输入。',
    );
  }
}

/** 脚本化 provider：用于测试与演示，按预设序列返回工具调用 */
export class ScriptedLlmProvider implements LlmProvider {
  readonly id = 'scripted';
  private i = 0;
  private readonly script: Array<{ name: string; input: unknown } | null>;
  constructor(script: Array<{ name: string; input: unknown } | null>) {
    this.script = script;
  }
  async complete(): Promise<LlmResponse> {
    const next = this.script[this.i++] ?? null;
    if (!next) return { content: '', toolCalls: [], finishReason: 'stop' };
    return {
      content: '',
      toolCalls: [{ id: `call_${this.i}`, name: next.name, input: next.input }],
      finishReason: 'tool_calls',
    };
  }
}
