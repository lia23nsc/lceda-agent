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
import { clusterFailures, renderClusters } from './failure-cluster.ts';
import { loadSnapshot, saveSnapshot, renderResumeContext } from './resume.ts';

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
  /** 硬上限：软预算用完但仍在推进时可以突破到这一步为止。默认 maxSteps 的 2 倍 */
  hardMaxSteps?: number;
  /** 超过软预算后，连续多少步没有新里程碑就提前收手。默认 6 */
  stallSteps?: number;
  /** 是否注入「上次运行的进度」（同工程重复运行时有用）。默认 true */
  resume?: boolean;
  systemPrompt?: string;
  finishCheck?: (steps: Step[]) => string | undefined;
  checkpoint?: boolean;
  allowToolCall?: (name: string, input: unknown) => boolean | string;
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
 * 稳定的 JSON 序列化：对象键排序，用于判断两次调用参数是否**真的完全相同**。
 * 直接用 JSON.stringify 会受键顺序影响，同样的参数可能序列化成不同字符串。
 */
function stableJson(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(x as Record<string, unknown>).sort()) {
        out[k] = walk((x as Record<string, unknown>)[k]);
      }
      return out;
    }
    return x;
  };
  try {
    return JSON.stringify(walk(v));
  } catch {
    return String(v);
  }
}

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
    return this.opts.toolFilter || kept.length ? kept : all;
  }

  /**
   * 中止时统一拼摘要：**任何一条中止路径都要带进度**。
   * 原来只有「超步数」那条带了，LLM 报错和连续失败这两条还是光秃秃一句 ——
   * 而后者恰恰是用户最需要知道「做到哪了」的时候（说明前面已经干了不少活）。
   */
  /**
   * 构造失败回填给模型的内容：**playbook + 重复失败聚类**两样都要带。
   *
   * 抽出来是因为有两条路径需要它：正常工具调用失败、以及「原样重试被拦截」。
   * 原来只有前者带这些提示，后者虽然也记进了 steps，但模型看不到聚类信息。
   */
  private buildFailurePayload(
    error: { code: string; message: string; fixHint?: string },
    steps: Step[],
  ): Record<string, unknown> {
    const advice = renderPlaybook(error.code);
    const recentFails = steps
      .slice(-12)
      .filter((st) => !st.result.ok)
      .map((st) => ({ tool: st.tool, code: st.result.error?.code ?? 'UNKNOWN' }));
    const clusters = clusterFailures(recentFails, 3);
    const clusterText = renderClusters(clusters);
    return {
      ...error,
      ...(advice ? { playbook: advice } : {}),
      ...(clusterText
        ? { repeatedFailure: { warning: clusterText, topCodes: clusters.map((c) => `${c.code}×${c.count}`) } }
        : {}),
    };
  }

  /**
   * 把这次运行的进度落盘，供**下一次运行**接着做。
   *
   * 四条出口都要调（超步数 / 连续失败 / LLM 报错 / 正常完成）——
   * 尤其前三条：那正是用户最需要「下次接着来」的时候。
   * 正常完成也存（endedBy:'done'），因为 loadSnapshot 会据此判断「不用再恢复」。
   */
  private persistRun(goal: string, steps: Step[], endedBy: 'budget' | 'failed' | 'llm' | 'done'): void {
    try {
      const report = summarizeProgress(
        steps.map((st) => ({
          tool: st.tool,
          ok: st.result?.ok === true,
          data: st.result?.ok === true ? st.result.data : undefined,
        })),
      );
      saveSnapshot(this.session.state, {
        at: new Date().toISOString(),
        goal,
        report,
        endedBy,
      });
      this.session.save();
    } catch {
      /* 快照存不下不影响本次运行结果 */
    }
  }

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
    ];

    // **跨会话恢复**：同工程上次跑到一半被截断时，把进度注入上下文。
    // 不做这件事的话，用户只能从头再来——而中止时打印的那段摘要只是给人看的文本，
    // 下一次运行完全不知道它存在。
    // 注入措辞明确区分「相关就接着做 / 全新任务就忽略」，避免把新任务带偏。
    let resumed = false;
    if (this.opts.resume !== false) {
      const snap = loadSnapshot(this.session.state);
      if (snap && snap.endedBy !== 'done') {
        messages.push({ role: 'user', content: renderResumeContext(snap) });
        resumed = true;
      }
    }
    messages.push({ role: 'user', content: goal });

    const maxSteps = this.opts.maxSteps ?? 24;
    const maxFails = this.opts.maxConsecutiveFailures ?? 3;
    /**
     * **软预算 + 硬上限 + 停滞检测**。
     *
     * 原来是单一固定值，两头都不对：
     *  · 简单任务（3 个器件的 LDO）实际 21 步就完成，预算 40 浪费
     *  · 复杂任务（Type-C + LDO 两级，6 器件 16 飞线）40 步不够，被硬切
     *
     * 现在：`maxSteps` 是软预算，用完后**只要还在推进就继续**，直到硬上限；
     * 反过来，如果连着 `stallSteps` 步都没有新里程碑，就算还没到软预算也提前收手
     * （省时间也省钱——停滞的任务再给 20 步也做不完）。
     */
    const hardMax = Math.max(maxSteps, this.opts.hardMaxSteps ?? Math.ceil(maxSteps * 2));
    const stallSteps = this.opts.stallSteps ?? 6;
    let consecutiveFailures = 0;
    let toolCallsTotal = 0;
    /** 签名 → 首次失败时的步号（用于拦截原样重试） */
    const failedSignatures = new Map<string, number>();
    let lastMilestoneCount = 0;
    let lastProgressAt = 0;
    let stopReason = '';

    while (true) {
      // 预算判定：软预算内直接放行；超软预算则看有没有推进
      if (steps.length >= hardMax) {
        stopReason = `已达硬上限 ${hardMax} 步`;
        break;
      }
      if (steps.length >= maxSteps) {
        const idle = steps.length - lastProgressAt;
        if (idle > stallSteps) {
          stopReason =
            `超过软预算 ${maxSteps} 步后，又连续 ${idle} 步没有新进展（硬上限 ${hardMax}）`;
          break;
        }
      }
      let response;
      try {
        response = await this.provider.complete(messages, this.exposedTools() as never);
      } catch (err) {
        this.persistRun(goal, steps, 'llm');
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
        const incomplete = this.opts.finishCheck?.(steps);
        if (incomplete) {
          this.persistRun(goal, steps, 'failed');
          return { ok: false, steps, failedAt: 'verification', summary: incomplete };
        }
        this.persistRun(goal, steps, 'done');
        return {
          ok: true,
          steps,
          summary: response.content || `完成，共 ${steps.length} 步`,
        };
      }

      for (const call of response.toolCalls) {
        const t0 = Date.now();
        const safeInput = unwrapToolInput(call.input);

        // **重复调用硬拦截。**
        // 实测踩过：`eda_wiring` 因 WIRING_WOULD_BREAK_NET 失败后，
        // Agent 用**完全相同的参数**又调了一次（fixHint 里明明写了「结果不会变，只会白耗步数」）。
        // playbook 的劝阻靠不住——模型就是会重试。所以这里直接挡掉：
        // 同 tool + 同参数 + 上一次失败过 → 不执行，直接回一条更强的提示让模型换策略。
        //
        // 只拦「上次失败过」的重复：轮询类调用（inspect/status/review）重复是正常的。
        const sig = `${call.name}:${stableJson(safeInput)}`;
        const prevFailed = failedSignatures.get(sig);
        if (prevFailed !== undefined) {
          const result: ToolResult = {
            ok: false,
            error: {
              code: 'DUPLICATE_CALL_BLOCKED',
              message:
                `这个调用和之前第 ${prevFailed} 步**参数完全相同**，那次已经失败过，` +
                '重复提交同样的参数结果不会变，所以这次没有执行。',
              fixHint:
                '换策略，别再原样重试：① 先 eda_inspect({full:true}) 看真实现状 ' +
                '② 按上一次的 fixHint 改参数（补齐引脚/换工具）③ 确实没法推进就如实报告卡在哪',
            },
          };
          const step: Step = {
            index: steps.length,
            tool: call.name,
            input: safeInput,
            result,
            ms: Date.now() - t0,
            at: new Date().toISOString(),
          };
          steps.push(step);
          toolCallsTotal++;
          consecutiveFailures++;
          const blockedPayload = this.buildFailurePayload(
            {
              code: 'DUPLICATE_CALL_BLOCKED',
              message: result.error?.message ?? '',
              ...(result.error?.fixHint ? { fixHint: result.error.fixHint } : {}),
            },
            steps,
          );
          this.opts.onStep?.(step.index, step.tool, false, step.ms, safeInput);
          this.opts.onStepRecorded?.(step.index, step.tool, false, step.ms, safeInput, blockedPayload);
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({ ok: false, ...blockedPayload }).slice(0, 6000),
          });
          if (consecutiveFailures >= maxFails) {
            this.persistRun(goal, steps, 'failed');
            return {
              ok: false,
              steps,
              failedAt: call.name,
              summary: this.abortSummary(
                `连续 ${maxFails} 次失败，已中止（最后一次是重复调用被拦截）`,
                steps,
              ),
            };
          }
          continue;
        }

        const decision = this.opts.allowToolCall?.(call.name, safeInput);
        const result: ToolResult = typeof decision === 'string'
          ? { ok: false, error: { code: 'DESIGN_REQUIREMENT_UNMET', message: decision } }
          : decision === false
          ? { ok: false, error: { code: 'TOOL_CALL_NOT_ALLOWED', message: '当前 Agent 不允许调用此工具或参数' } }
          : await this.registry.call(call.name, safeInput, this.session.context());
        // An EDA call can already have changed the editor, including a partial failure.
        // Save the matching project state before reporting the result to the model.
        if (this.opts.checkpoint && decision !== false && typeof decision !== 'string') this.session.save();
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
        // 工具结果必须以 tool 消息回填。
        //
        // **失败时自动附上已知修法与重复失败聚类**（见 buildFailurePayload）。
        // 模型拿到 ok:false 时常见反应是「用完全相同的参数再试一次」，
        // 实测会连挂 3 次然后中止，白烧步数。把出路直接塞进错误里，模型不用额外调工具就能看到。
        // 注意：payload 必须在回调之前算好（曾经写反顺序导致 TDZ 报错）。
        const payload = result.ok ? result.data : this.buildFailurePayload(result.error, steps);

        this.opts.onStep?.(step.index, step.tool, result.ok, step.ms, safeInput);
        // 回调传 **payload**（含 playbook / repeatedFailure），调用方能看到模型实际收到了什么
        this.opts.onStepRecorded?.(step.index, step.tool, result.ok, step.ms, safeInput, payload);
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify(payload).slice(0, 6000),
        });

        // 记下失败签名，供后续拦截原样重试
        if (!result.ok) {
          if (result.error.code !== 'DESIGN_REQUIREMENT_UNMET' && !failedSignatures.has(sig)) failedSignatures.set(sig, step.index);
        } else {
          failedSignatures.delete(sig); // 成功过就解除封锁（状态已变，允许再试）
        }

        // **用进度里程碑数增长来判断「有没有推进」**——比「工具是否成功」精确得多：
        // Agent 可以一直成功调用 eda_inspect 却什么都没做出来，那不算进展。
        if (result.ok) {
          const snapshot = summarizeProgress(
            steps.map((st) => ({
              tool: st.tool,
              ok: st.result?.ok === true,
              data: st.result?.ok === true ? st.result.data : undefined,
            })),
          );
          if (snapshot.done.length > lastMilestoneCount) {
            lastMilestoneCount = snapshot.done.length;
            lastProgressAt = steps.length;
          }
        }

        consecutiveFailures = result.ok ? 0 : consecutiveFailures + 1;
        if (consecutiveFailures >= maxFails) {
          this.persistRun(goal, steps, 'failed');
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

    }

    // 超步数：走统一的 abortSummary（和 LLM 失败、连续失败用的是同一套进度还原）
    this.persistRun(goal, steps, 'budget');
    return {
      ok: false,
      steps,
      failedAt: 'maxSteps',
      summary: this.abortSummary(
        `${stopReason || `已达步数上限 ${hardMax}`}（工具调用 ${toolCallsTotal} 次），已中止`,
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
