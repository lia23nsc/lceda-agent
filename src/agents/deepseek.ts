/**
 * DeepSeek provider（OpenAI 兼容的 chat + tools 协议）。
 *
 * 关键点：
 *  · 工具结果必须以 `role:'tool'` + `tool_call_id` 回填，否则模型看不到执行结果；
 *  · 没有 API key 时**明确报错**，不静默降级成"假回答"；
 *  · 任何 HTTP/协议错误都带上原始信息，方便定位是被风控还是 key 失效。
 */

import type {
  LlmFinishReason,
  LlmMessage,
  LlmProvider,
  LlmResponse,
  LlmToolCall,
  ToolSpec,
} from '../agent/types.ts';

export type DeepSeekOptions = {
  providerName?: 'deepseek' | 'qwen' | 'compatible';
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  fetchImpl?: typeof fetch;
};

type OpenAiTool = {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
};

type OpenAiMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

/**
 * 解析 tool_call 的 arguments。
 *
 * 实测到的两种畸形（qwen-plus）：
 *  1. **双重编码**：arguments 是 `"{\"nets\": [...]}"`（JSON 字符串字面量），parse 一次得到 string；
 *  2. **转义但缺外层引号**：arguments 是 `{\"nets\": [...]}`，
 *     直接 parse 会在 `\"` 处报 `Expected ',' or '}' after property value`。
 *
 * 所以按顺序试：直接 parse → 剥一层字符串 → 去转义 → 才兜底成 __raw。
 */
export function parseToolArguments(raw: string | undefined | null): unknown {
  if (!raw) return {};
  const stack: string[] = [raw];

  while (stack.length > 0) {
    const text = stack.shift()!.trim();
    if (!text) return {};

    // ① 直接解析
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'string') {
        stack.push(parsed); // 双重编码，继续剥
        continue;
      }
      return parsed;
    } catch {
      /* 继续尝试 */
    }

    // ② 去掉反斜杠转义后再解析（支持 \" \\ \/ 这类）
    try {
      const unescaped = text.replace(/\\(.)/g, '$1');
      if (unescaped !== text) {
        const parsed: unknown = JSON.parse(unescaped);
        if (typeof parsed === 'string') {
          stack.push(parsed);
          continue;
        }
        return parsed;
      }
    } catch {
      /* 继续尝试 */
    }

    // ③ 有些兼容端点会把 JSON 包在代码围栏或说明文字里。
    const embedded = extractObject(text);
    if (embedded) {
      try {
        return JSON.parse(embedded);
      } catch {
        /* 继续尝试 */
      }
    }

    // ④ 补外层引号，当成字符串字面量解一次
    try {
      const asString = JSON.parse(`"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
      if (typeof asString === 'string' && asString !== text) {
        stack.push(asString);
        continue;
      }
    } catch {
      /* 落到兜底 */
    }
  }

  return {
    __raw: raw,
    __rawLen: raw.length,
    __rawHead: raw.slice(0, 60),
    __rawTail: raw.slice(-60),
  };
}

/** Find the first complete JSON object without trusting surrounding prose. */
function extractObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      stack.push('}');
    } else if (char === '[') {
      stack.push(']');
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return undefined;
      if (stack.length === 0) return text.slice(start, index + 1);
    }
  }
  // Some OpenAI-compatible endpoints omit only the final closing brace.
  // Complete the delimiter stack and let the caller's parser validate the
  // resulting value. If anything else follows the truncated JSON, parsing
  // still fails and the raw input remains untouched.
  if (inString || stack.length === 0) return undefined;
  return text.slice(start) + stack.reverse().join('');
}

/** 我们的 ToolSpec → OpenAI function 定义 */function toOpenAiTools(tools: ToolSpec[]): OpenAiTool[] {
  return tools
    .filter((t) => t.implemented)
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
}

function toOpenAiMessages(messages: LlmMessage[]): OpenAiMessage[] {
  return messages.map((m): OpenAiMessage => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    if (m.role === 'assistant') {
      const base: OpenAiMessage = { role: 'assistant', content: m.content || null };
      if (m.toolCalls && m.toolCalls.length > 0) {
        base.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        }));
      }
      return base;
    }
    return { role: m.role, content: m.content };
  });
}

export class DeepSeekProvider implements LlmProvider {
  readonly id: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly temperature: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: DeepSeekOptions = {}) {
    const key = opts.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '';
    if (!key.trim()) {
      throw new Error(
        '缺少 DeepSeek API key：请设置环境变量 DEEPSEEK_API_KEY。\n' +
          '  Windows PowerShell: $env:DEEPSEEK_API_KEY="sk-..."\n' +
          '  bash: export DEEPSEEK_API_KEY=sk-...',
      );
    }
    this.apiKey = key.trim();
    this.model = opts.model ?? process.env.DEEPSEEK_MODEL ?? 'deepseek-chat';
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.maxTokens = opts.maxTokens ?? 4096;
    this.temperature = opts.temperature ?? 0.2;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.id = `${opts.providerName ?? 'deepseek'}:${this.model}`;
  }

  async complete(messages: LlmMessage[], tools: ToolSpec[]): Promise<LlmResponse> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const body: Record<string, unknown> = {
        model: this.model,
        messages: toOpenAiMessages(messages),
        max_tokens: this.maxTokens,
        temperature: this.temperature,
        stream: false,
      };
      const openAiTools = toOpenAiTools(tools);
      if (openAiTools.length > 0) {
        body.tools = openAiTools;
        body.tool_choice = 'auto';
      }

      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`${this.id} HTTP ${res.status}${res.status === 401 ? ": authentication failed" : ""}`);
      }

      let data: {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
          };
          finish_reason?: string;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`${this.id} 返回非 JSON`);
      }

      const choice = data.choices?.[0];
      if (!choice) throw new Error(`${this.id} 返回没有 choices`);

      const toolCalls: LlmToolCall[] = [];
      for (const tc of choice.message?.tool_calls ?? []) {
        toolCalls.push({
          id: tc.id,
          name: tc.function.name,
          input: parseToolArguments(tc.function.arguments),
        });
      }

      const finish: LlmFinishReason =
        choice.finish_reason === 'tool_calls'
          ? 'tool_calls'
          : choice.finish_reason === 'length'
            ? 'length'
            : choice.finish_reason === 'stop'
              ? 'stop'
              : 'unknown';

      return {
        content: choice.message?.content ?? '',
        toolCalls,
        finishReason: finish,
        ...(data.usage
          ? {
              usage: {
                promptTokens: data.usage.prompt_tokens ?? 0,
                completionTokens: data.usage.completion_tokens ?? 0,
              },
            }
          : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 按环境变量构造 provider；没有 key 返回 null（由调用方决定是报错还是走确定性路径） */
export function providerFromEnv(): LlmProvider | null {
  if (!process.env.DEEPSEEK_API_KEY) return null;
  try {
    return new DeepSeekProvider();
  } catch {
    return null;
  }
}
