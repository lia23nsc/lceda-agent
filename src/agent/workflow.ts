import type {
  RunResult,
  SessionHandle,
  Step,
  ToolContext,
  ToolResult,
} from './types.ts';
import { journalReceipt } from './reconcile.ts';
import type { FabBundle } from './delivery.ts';
import {
  rolesFor,
  attachFlow,
  begin,
  block,
  readFlow,
  settle,
  type Action,
  type Check,
  type FlowState,
  type Placement,
  type VerifiedFile,
} from './workflow-state.ts';
import { checkAction, nextAction } from '../design/recipes/usb-c-power.ts';

export type WorkflowDependencies = {
  journal?: boolean;
  session: SessionHandle;
  call: (name: string, input: unknown, ctx: ToolContext) => Promise<ToolResult>;
  select?: (sessionId: string) => Promise<FlowState['spec']['lockedParts']>;
  propose: (placed: Placement[]) => Promise<unknown>;
  verify: (dir: string, bundle: FabBundle) => Promise<Check<VerifiedFile[]>>;
  record: (step: Step) => void;
};

function failure(summary: string, failedAt: string, steps: Step[] = []): RunResult {
  return { ok: false, summary, failedAt, steps };
}

function asWorkflowResult(result: Check<VerifiedFile[]>): ToolResult {
  return result.ok
    ? { ok: true, data: { files: result.value } }
    : { ok: false, error: result.error };
}

function saveCurrent(session: SessionHandle, state: FlowState): void {
  session.state.design = attachFlow(session.state.design, state);
  session.save();
}

function placementsInOrder(state: FlowState): Placement[] {
  return rolesFor(state.spec).map((role) => state.placed[role]).filter(
    (placement): placement is Placement => Boolean(placement),
  );
}

function normalizedNets(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const nets = value.map((raw) => {
    const net = raw as { name?: unknown; pins?: unknown };
    if (typeof net?.name !== 'string' || !Array.isArray(net.pins) ||
      !net.pins.every((pin) => typeof pin === 'string')) return null;
    return { name: net.name, pins: [...net.pins].sort() };
  });
  if (nets.some((net) => net === null)) return null;
  return JSON.stringify((nets as Array<{ name: string; pins: string[] }>)
    .sort((left, right) => left.name.localeCompare(right.name)));
}

export async function runWorkflow(
  initial: FlowState,
  deps: WorkflowDependencies,
): Promise<RunResult> {
  const old = readFlow(deps.session.state.design);
  if (!old.ok) return failure(`WORKFLOW_STATE_INVALID: ${old.error.message}`, 'state');

  let current = old.value ?? structuredClone(initial);
  if (old.value && old.value.taskId !== initial.taskId) {
    return failure('WORKFLOW_STATE_INVALID: 会话属于另一个工作流任务', 'state');
  }
  if (old.value && old.value.nextSeq > initial.nextSeq) {
    return failure('WORKFLOW_RECONCILE_REQUIRED: 磁盘状态比调用方状态更新', 'state');
  }
  if (current.pending) {
    return failure('WORKFLOW_RECONCILE_REQUIRED: 存在未结动作，必须先读回核对', current.stage);
  }
  if (current.status === 'blocked') {
    return failure(`WORKFLOW_ACTION_DENIED: 工作流已阻塞（${current.fault?.code ?? 'UNKNOWN'}）`, current.stage);
  }
  if (current.status === 'done') {
    return { ok: true, steps: [], summary: '工作流已处于 DONE 状态，没有重复调用工具' };
  }
  if (deps.session.state.locks.some((lock) => lock.strength === 'hard')) {
    return failure('WORKFLOW_ACTION_DENIED: 新参考工作流与现有 hard lock 的对应关系未确认', current.stage);
  }

  const steps: Step[] = [];
  let proposalRequests = 0;
  const expectedCalls = 11 + rolesFor(current.spec).length;
  const completedCalls = Math.min(current.nextSeq,expectedCalls);
  let calls = 0;

  while (current.stage !== 'DONE') {
    if (current.nextSeq >= current.maxSteps) {
      return failure(
        `WORKFLOW_BUDGET_EXCEEDED: 步骤预算 ${current.maxSteps} 已用尽`,
        current.stage,
        steps,
      );
    }

    if (current.stage === 'SEARCH' && current.project && deps.select && !Object.keys(current.spec.lockedParts).length) {
      try {
        current.spec.lockedParts = await deps.select(current.project.sessionId);
        saveCurrent(deps.session, current);
      } catch (error) {
        return failure(String(error), 'SEARCH', steps);
      }
    }
    let action: Action;
    if (current.stage === 'WIRE') {
      proposalRequests++;
      let proposal: unknown;
      try {
        proposal = await deps.propose(placementsInOrder(current));
      } catch (err) {
        const code = err !== null && typeof err === 'object'
          ? (err as { code?: unknown }).code
          : undefined;
        const prefix = typeof code === 'string' && code.trim()
          ? code
          : 'WORKFLOW_PROVIDER_FAILED';
        const message = err instanceof Error ? err.message : String(err);
        return failure(
          `${prefix}: ${message}`,
          'WIRE',
          steps,
        );
      }
      const proposed = nextAction(current, proposal);
      if (!proposed.ok) {
        return failure(`${proposed.error.code}: ${proposed.error.message}`, 'WIRE', steps);
      }
      action = proposed.value;
    } else {
      const proposed = nextAction(current);
      if (!proposed.ok) {
        return failure(`${proposed.error.code}: ${proposed.error.message}`, current.stage, steps);
      }
      action = proposed.value;
    }

    const checked = checkAction(current, action);
    if (!checked.ok) {
      return failure(`${checked.error.code}: ${checked.error.message}`, current.stage, steps);
    }
    const begun = begin(current, action);
    if (!begun.ok) {
      return failure(`${begun.error.code}: ${begun.error.message}`, current.stage, steps);
    }
    const registered = begun.value;
    const pending = registered.pending!;

    try {
      saveCurrent(deps.session, registered);
    } catch (err) {
      return failure(`WORKFLOW_IO_FAILED: 写前保存失败：${(err as Error).message}`, current.stage, steps);
    }

    const startedAt = Date.now();
    let result: ToolResult;
    try {
      if (current.stage === 'VERIFY') {
        result = asWorkflowResult(await deps.verify(
          deps.session.state.projectDir,
          current.bundle!,
        ));
      } else {
        calls++;
        result = await deps.call(
          pending.action.tool,
          structuredClone(pending.action.input),
          deps.session.context(),
        );
      }
    } catch (err) {
      result = {
        ok: false,
        error: { code: 'WORKFLOW_IO_FAILED', message: (err as Error).message },
      };
    }
    if (current.stage === 'WIRE' && result.ok) {
      const intent = (deps.session.state.design as {
        eda?: { intent?: { nets?: unknown } };
      } | null)?.eda?.intent?.nets;
      const registeredNets = registered.pending!.action.input.nets;
      if (!normalizedNets(intent) || normalizedNets(intent) !== normalizedNets(registeredNets)) {
        result = {
          ok: false,
          error: {
            code: 'WORKFLOW_EVIDENCE_MISSING',
            message: 'WIRE 回执后保存的 intent.nets 与登记输入不一致或不可读',
          },
        };
      }
    }

    const step: Step = {
      index: pending.seq,
      tool: pending.action.tool,
      input: structuredClone(pending.action.input),
      result,
      ms: Math.max(0, Date.now() - startedAt),
      at: new Date().toISOString(),
    };
    steps.push(step);

    const receipt = {
      seq: pending.seq,
      version: pending.version,
      result,
      ...(current.stage === 'PROJECT' && result.ok
        ? actualProject(deps.session.state.design)
        : {}),
    };
    const settled = settle(registered,receipt);
    if (!settled.ok) {
      const stopped = block(registered, settled.error);
      try {
        saveCurrent(deps.session, stopped);
      } catch (saveError) {
        return failure(
          `WORKFLOW_IO_FAILED: ${settled.error.code}: ${settled.error.message}; 阻塞状态保存失败：${(saveError as Error).message}`,
          current.stage,
          steps,
        );
      }
      try {
        deps.record(step);
      } catch (recordError) {
        return failure(
          `WORKFLOW_IO_FAILED: ${recordError instanceof Error ? recordError.message : String(recordError)}`,
          'record',
          steps,
        );
      }
      return failure(
        `${settled.error.code}: ${settled.error.message}`,
        current.stage,
        steps,
      );
    }

    try {
      if (deps.journal) journalReceipt(deps.session,registered,receipt);
      saveCurrent(deps.session, settled.value);
    } catch (err) {
      return failure(`WORKFLOW_IO_FAILED: 回执后保存失败：${(err as Error).message}`, current.stage, steps);
    }
    try {
      deps.record(step);
    } catch (err) {
      return failure(`WORKFLOW_IO_FAILED: 步骤记录失败：${(err as Error).message}`, 'record', steps);
    }
    current = settled.value;
  }

  if (proposalRequests > 1) {
    return failure('WORKFLOW_ACTION_DENIED: 正常轨迹只能请求一次连线提案', 'WIRE', steps);
  }
  if (completedCalls + calls !== expectedCalls) {
    return failure(`WORKFLOW_EVIDENCE_MISSING: 预期 ${expectedCalls} 次工具调用，实际 ${calls}`, 'DONE', steps);
  }
  return {
    ok: true,
    steps,
    summary: `Type-C 参考工作流完成：${completedCalls + calls} 次工具调用、${current.nextSeq} 个步骤、版本 ${current.version}`,
  };
}

function actualProject(design: unknown): { project?: FlowState['project'] } {
  const eda = (design as { eda?: Record<string, unknown> } | null)?.eda;
  if (!eda ||
    typeof eda.projectId !== 'string' ||
    typeof eda.sessionId !== 'string' ||
    typeof eda.schematicUuid !== 'string' ||
    typeof eda.pageUuid !== 'string') return {};
  return {
    project: {
      projectId: eda.projectId,
      sessionId: eda.sessionId,
      schematicUuid: eda.schematicUuid,
      pageUuid: eda.pageUuid,
    },
  };
}
