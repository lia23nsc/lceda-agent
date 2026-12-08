/**
 * 两种编排：LLM 驱动的 AgentLoop，与无模型的确定性 Pipeline。
 *
 * 为什么两种都要：
 *  · AgentLoop 面向"人说话 → 系统干活"，需要模型做意图理解；
 *  · Pipeline 面向 CI、批量、离线场景，同一套工具、同样的校验闸，但不花 token。
 * 二者共用 ToolRegistry，所以行为一致——这是"框架"的核心价值。
 */

import { ToolRegistry, type Session } from './session.ts';
import type { LlmMessage, LlmProvider, RunResult, Step, ToolResult } from './types.ts';
import { renderPlaybook } from './error-playbook.ts';
import { summarizeProgress, renderProgress } from './progress.ts';

function now(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// LLM 驱动的循环
// ---------------------------------------------------------------------------

export type AgentLoopOptions = {
  maxSteps?: number;
  /** 连续失败多少次后中止 */
  maxConsecutiveFailures?: number;
  onStep?: (index: number, tool: string, ok: boolean, ms: number, input?: unknown) => void;
  /** 落盘钩子：拿到完整 result（onStep 只拿到 input） */
  onStepRecorded?: (index: number, tool: string, ok: boolean, ms: number, input: unknown, result: unknown) => void;
  systemPrompt?: string;
  /**
   * **工具白名单**：只有名字匹配的工具会暴露给模型。
   *
   * 为什么需要：注册表里有 33 个工具，其中 12 个是 `wish_*`（B 路径：
   * 生成 .eprj3 文件，不碰编辑器）。而 Agent 走 A 路径（驱动实时编辑器）。
   * 不隔离的话模型会看到 `wish_gen_schematic` 这类名字，误以为可以「生成原理图」，
   * 实际会产出一份和当前会话完全无关的文件——用户看到的图和编辑器里的对不上。
   *
   * 默认只给 `eda_*`。
   */
  toolFilter?: (name: string) => boolean;
};

/**
 * 兜底：把 `{__raw: "<json 字符串>"}` 解开。
 *
 * provider 层已经尝试过剥双重编码，但模型偶尔还会给出更怪的转义组合。
 * 在循环层统一兜一次，让所有工具都受益，而不是每个工具各自处理。
 */
export function unwrapToolInput(input: unknown): unknown {
  let cur = input;
  for (let i = 0; i < 3; i++) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return cur;
    const rec = cur as Record<string, unknown>;
    const raw = rec.__raw;
    if (typeof raw !== 'string') return cur;
    try {
      cur = JSON.parse(raw);
    } catch {
      return cur;
    }
  }
  return cur;
}

export class AgentLoop {
  private readonly registry: ToolRegistry;
  private readonly provider: LlmProvider;
  private readonly session: Session;
  private readonly opts: AgentLoopOptions;

  constructor(
    registry: ToolRegistry,
    provider: LlmProvider,
    session: Session,
    opts: AgentLoopOptions = {},
  ) {
    this.registry = registry;
    this.provider = provider;
    this.session = session;
    this.opts = opts;
  }

  /** 暴露给模型的工具集：默认只给 A 路径的 eda_*，把 B 路径的 wish_* 挡在外面 */
  private exposedTools(): Array<{ name: string }> {
    const filter = this.opts.toolFilter ?? ((n: string) => n.startsWith('eda_'));
    const all = this.registry.list() as Array<{ name: string }>;
    const kept = all.filter((t) => filter(t.name));
    // 兜底：白名单把工具全过滤掉了也要能跑（否则模型手上一个工具都没有）
    return kept.length > 0 ? kept : all;
  }

  /**
   * 中止时统一拼摘要：**任何一条中止路径都要带进度**。
   * 原来只有「超步数」那条带了，LLM 报错和连续失败这两条还是光秃秃一句 ——
   * 而后者恰恰是用户最需要知道「做到哪了」的时候（说明前面已经干了不少活）。
   */
  private abortSummary(reason: string, steps: Step[]): string {
    const report = summarizeProgress(
      steps.map((st) => ({
        tool: st.tool,
        ok: st.result?.ok === true,
        data: st.result?.ok === true ? st.result.data : undefined,
      })),
    );
    return steps.length > 0 ? `${reason}\n${renderProgress(report)}` : reason;
  }

  async run(goal: string): Promise<RunResult> {
    const steps: Step[] = [];
    const messages: LlmMessage[] = [
      { role: 'system', content: this.opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT },
      { role: 'user', content: goal },
    ];

    const maxSteps = this.opts.maxSteps ?? 24;
    const maxFails = this.opts.maxConsecutiveFailures ?? 3;
    let consecutiveFailures = 0;
    let toolCallsTotal = 0;

    while (steps.length < maxSteps) {
      let response;
      try {
        response = await this.provider.complete(messages, this.exposedTools() as never);
      } catch (err) {
        return {
          ok: false,
          steps,
          failedAt: 'llm',
          summary: this.abortSummary(`LLM 调用失败：${(err as Error).message}`, steps),
        };
      }

      // assistant 轮：内容与 tool_calls 一起入历史（缺了 tool_calls，回填的 tool 消息会被模型拒绝）
      if (response.content || response.toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: response.content,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
        });
      }

      if (response.toolCalls.length === 0) {
        return {
          ok: true,
          steps,
          summary: response.content || `完成，共 ${steps.length} 步`,
        };
      }

      for (const call of response.toolCalls) {
        const t0 = Date.now();
        const safeInput = unwrapToolInput(call.input);
        const result = await this.registry.call(call.name, safeInput, this.session.context());
        const step: Step = {
          index: steps.length,
          tool: call.name,
          input: safeInput,
          result,
          ms: Date.now() - t0,
          at: now(),
        };
        steps.push(step);
        toolCallsTotal++;
        this.session.log(
          `[${step.index}] ${step.tool} → ${result.ok ? 'ok' : result.error.code} (${step.ms}ms)`,
        );
        this.opts.onStep?.(step.index, step.tool, result.ok, step.ms, safeInput);
        this.opts.onStepRecorded?.(step.index, step.tool, result.ok, step.ms, safeInput, result.ok ? result.data : result.error);

        // 工具结果必须以 tool 消息回填。
        //
        // **失败时自动附上已知修法**：模型拿到 ok:false 时常见反应是
        // "用完全相同的参数再试一次"，实测会连挂 3 次然后中止，白烧步数。
        // 把 playbook 里的「该怎么做 / 禁止做什么」直接塞进错误里，
        // 模型不用额外调工具就能看到出路。
        const payload = result.ok
          ? result.data
          : (() => {
              const advice = renderPlaybook(result.error.code);
              return advice ? { ...result.error, playbook: advice } : result.error;
            })();
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify(payload).slice(0, 6000),
        });

        consecutiveFailures = result.ok ? 0 : consecutiveFailures + 1;
        if (consecutiveFailures >= maxFails) {
          return {
            ok: false,
            steps,
            failedAt: call.name,
            summary: this.abortSummary(
              `连续 ${maxFails} 次失败，已中止：${result.ok ? '' : result.error.message}`,
              steps,
            ),
          };
        }
      }

      if (steps.length >= maxSteps) break;
    }

    // 超步数：走统一的 abortSummary（和 LLM 失败、连续失败用的是同一套进度还原）
    return {
      ok: false,
      steps,
      failedAt: 'maxSteps',
      summary: this.abortSummary(
        `超过最大步数 ${maxSteps}（工具调用 ${toolCallsTotal} 次），已中止`,
        steps,
      ),
    };
  }
}

const DEFAULT_SYSTEM_PROMPT = `你是硬件设计 Agent。规则：
1. 任何设计结论都必须来自工具结果，不得凭空断言。
2. 工具返回 ok:false 时，先读 error.code 与 fixHint，再决定下一步；不要重复同样的失败调用。
3. 涉及器件选型时，必须展示被淘汰项与理由，不得只给一个结论。
4. 产出前必须跑 eda_review；有 error 不得声称完成。`;

// ---------------------------------------------------------------------------
// 确定性流水线
// ---------------------------------------------------------------------------

export type PipelineStep = { tool: string; input?: unknown };

export type PipelineResult = RunResult & { artifacts: string[] };

/**
 * 按预设顺序执行工具。任何一步失败即停——不做"跳过继续"，
 * 否则会产出半成品工程，比失败更糟。
 */
export class Pipeline {
  private readonly registry: ToolRegistry;
  private readonly session: Session;

  constructor(registry: ToolRegistry, session: Session) {
    this.registry = registry;
    this.session = session;
  }

  async run(plan: PipelineStep[]): Promise<PipelineResult> {
    const steps: Step[] = [];
    const artifacts: string[] = [];

    for (const item of plan) {
      const t0 = Date.now();
      const result: ToolResult = await this.registry.call(item.tool, item.input ?? {}, this.session.context());
      const step: Step = {
        index: steps.length,
        tool: item.tool,
        input: item.input ?? {},
        result,
        ms: Date.now() - t0,
        at: now(),
      };
      steps.push(step);
      this.session.log(
        `[${step.index}] ${step.tool} → ${result.ok ? 'ok' : result.error.code} (${step.ms}ms)`,
      );

      if (!result.ok) {
        return {
          ok: false,
          steps,
          failedAt: item.tool,
          summary: `${item.tool} 失败：${result.error.code} — ${result.error.message}`,
          artifacts,
        };
      }
      if (item.tool === 'wish_export' && result.ok) {
        const data = result.data as { artifacts?: Array<{ path: string }> };
        for (const a of data.artifacts ?? []) artifacts.push(a.path);
      }
    }

    return { ok: true, steps, summary: `完成，共 ${steps.length} 步`, artifacts };
  }
}
