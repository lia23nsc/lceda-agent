import { isDeepStrictEqual } from 'node:util';
import { reconcile } from '../agent/reconcile.ts';
import { invoke } from '../lceda/cli.ts';
import { settle, type Receipt } from '../agent/workflow-state.ts';
import {compilePower} from './power-contract.ts';
import { prepareInput, replayInput } from './typec-input.ts';
import {selectionFlags} from '../design/recipes/power-plan.ts';
import { AUTO_ID, discover, replaySelection } from '../design/recipes/typec-selection.ts';
/**
 * USB-C Type-C reference entry.
 *
 * This module owns the composition boundary for the fixed reference workflow:
 * it creates the session, binds the registry/transcript, asks the model for the
 * one local WIRE proposal, and delegates every state transition to
 * `runWorkflow`. It never exposes arbitrary EDA tools to the model.
 */

import { randomUUID } from 'node:crypto';
import { existsSync,writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRegistry } from '../tools/index.ts';
import { Session, type ToolRegistry } from '../agent/session.ts';
import { TranscriptStore } from '../agent/transcript.ts';
import { runWorkflow, type WorkflowDependencies } from '../agent/workflow.ts';
import {
  verifiedExits,
  rolesFor,
  createFlow,
  readFlow,
  type Check,
  type FlowState,
  type Placement,
  type VerifiedFile,
} from '../agent/workflow-state.ts';
import { verifyFabFiles, type FabBundle } from '../agent/delivery.ts';
import { referenceSpec, nextAction, expectedNets } from '../design/recipes/usb-c-power.ts';
import type {
  JsonSchema,
  LlmMessage,
  LlmProvider,
  LlmResponse,
  RunResult,
  SessionHandle,
  ToolResult,
  ToolSpec,
} from '../agent/types.ts';

// Resume only a journaled PLACE in an isolated automatic-selection project.
export async function resumePlacement(directory:string) {
  const dir = resolve(directory);
  const session = Session.open(dir);
  const read = readFlow(session.state.design);
  const receipt = (session.state.design as {receipt?:{receipt:Receipt}})?.receipt?.receipt;
  if (!read.ok || !read.value?.pending || !receipt || read.value.stage !== 'PLACE' ||
      read.value.modelId !== AUTO_ID || !read.value.project || read.value.maxSteps < expectedSteps(read.value).length)
    throw Error('Expected a pending automatic PLACE');
  const flow = read.value;
  const roles = rolesFor(flow.spec);
  const pending = flow.pending!;
  const seq = pending.seq;
  const preview = settle(flow,receipt);
  if (!preview.ok || seq < 3 || seq >= 3+roles.length || pending.action.role !== roles[seq-3] ||
      Object.keys(preview.value.placed).length !== seq-2 ||
      !isDeepStrictEqual(flow.spec.lockedParts,replaySelection(dir,...selectionFlags(flow.spec)))) throw Error('Placement evidence mismatch');
  if (flow.spec.voltageMv.source === 'user' &&
      !isDeepStrictEqual({...flow.spec,lockedParts:{}},replayInput(dir,flow.taskId))) throw Error('Goal mismatch');
  const transcript = TranscriptStore.resume(dir,TYPEC_REFERENCE_TASK,AUTO_ID,expectedSteps(flow).slice(0,seq));
  const project = flow.project!;
  const live = await invoke<Array<{id:string;designator:string}>>(project.sessionId,`
    const parts = await eda.sch_PrimitiveComponent.getAll('part');
    return parts.map(c=>({id:c.primitiveId || c.getState_PrimitiveId?.(),
      designator:c.designator || c.getState_Designator?.()}));
  `);
  if (!live.ok || !Array.isArray(live.value)) throw Error('Live placement unavailable');
  const parts: Array<{id:string;designator:string}> = live.value;
  const expected = Object.values(preview.value.placed);
  if (parts.length !== expected.length || expected.some(p =>
    !parts.some(c=>c.id===p.componentId && c.designator===p.designator))) throw Error('Live placement mismatch '+JSON.stringify({parts,expected:expected.map(p=>[p.componentId,p.designator])}));
  const next = await reconcile(dir,undefined,flow);
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(preview.value)),JSON.parse(JSON.stringify(next))))
    throw Error('State changed during recovery');
  const resumed = Session.open(dir);
  const disk = readFlow(resumed.state.design);
  if (!disk.ok || !isDeepStrictEqual(disk.value,JSON.parse(JSON.stringify(next)))) throw Error('Stale resume');
  transcript.step(seq,pending.action.tool,pending.action.input,true,0,receipt.result.ok ? receipt.result.data : null);
  transcript.note('Recovered PLACE from durable receipt and live component IDs. Original duration unavailable.');
  const result = await runWorkflow(next,workflowDependencies(resumed,createRegistry(),null,transcript,verifyFabFiles));
  transcript.end(result.ok,result.summary,result.failedAt);
  return result;
}

export const RULE_ID = 'rules:usb-c-power/v1';
export const TYPEC_REFERENCE_TASK = 'typec-reference/v1';

export type ReferenceRegistry = Pick<ToolRegistry, 'call'>;

export type ReferenceTranscript = {
  readonly path?: string;
  start(goal: string, model: string, dir: string): void;
  step(i: number, tool: string, input: unknown, ok: boolean, ms: number, result: unknown): void;
  end(ok: boolean, summary: string, failedAt?: string): void;
};

export type ReferenceVerify = (dir: string, bundle: FabBundle) => Promise<Check<VerifiedFile[]>>;

/**
 * Optional injection points. Production uses the concrete defaults; tests can
 * replace each boundary without importing the CLI or touching a real editor.
 */
export type ReferenceDependencies = {
  session?: SessionHandle;
  registry?: ReferenceRegistry;
  transcript?: ReferenceTranscript;
  verify?: ReferenceVerify;
  taskId?: string;
};

export type ReferenceOptions = {
  goal?: string;
  structured?:{input:unknown;prior?:{indicator:boolean;filterCap:boolean};sourceDigest?:string};
  dir: string;
  provider: LlmProvider | null;
  modelId: string;
  maxSteps?: number;
  /** Optional direct injection, useful for offline tests. */
  session?: SessionHandle;
  registry?: ReferenceRegistry;
  transcript?: ReferenceTranscript;
  verify?: ReferenceVerify;
  taskId?: string;
  /** Grouped form of the same optional injection points. */
  dependencies?: ReferenceDependencies;
};

export type ReferenceRoundEvidence = {
  taskId: string;
  projectId: string;
  modelId: string;
  version: number;
  transcriptPath: string;
  placements: Placement[];
  nets: FlowState['nets'];
  files: VerifiedFile[];
};

export type ReferenceSetupCode =
  | 'INVALID_INPUT'
  | 'REFERENCE_VERIFY_UNAVAILABLE'
  | 'WORKFLOW_STATE_INVALID'
  | 'WORKFLOW_IO_FAILED';

export class ReferenceSetupError extends Error {
  readonly code: ReferenceSetupCode;
  readonly exitCode = 2;

  constructor(code: ReferenceSetupCode, message: string) {
    super(message);
    this.name = 'ReferenceSetupError';
    this.code = code;
  }
}

type ProposalIssue = {
  code: string;
  message: string;
};

class ProposalError extends Error {
  readonly code: string;

  constructor(issue: ProposalIssue) {
    super(issue.message);
    this.name = 'ProposalError';
    this.code = issue.code;
  }
}

const pinSchema: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    pins: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['name', 'pins'],
  additionalProperties: false,
};

const wiringSchema: JsonSchema = {
  type: 'object',
  properties: {
    nets: {
      type: 'array',
      items: pinSchema,
    },
  },
  required: ['nets'],
  additionalProperties: false,
};

/**
 * The model gets only this one local capability. The host supplies the
 * `powerSymbols` option and all execution order.
 */
const wiringTool: ToolSpec = {
  name: 'eda_wiring',
  title: '提交 USB-C 四网提案',
  description: '只提交 nets 数组。宿主验证实际位号和引脚后执行。',
  inputSchema: wiringSchema,
  idempotent: false,
  implemented: true,
  handler: async () => ({
    ok: false,
    error: {
      code: 'WORKFLOW_ACTION_DENIED',
      message: '提案工具只供模型描述，不能由执行器直接调用',
    },
  }),
};

function optionsDependencies(opts: ReferenceOptions): ReferenceDependencies {
  return {
    ...opts.dependencies,
    ...(opts.session ? { session: opts.session } : {}),
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(opts.transcript ? { transcript: opts.transcript } : {}),
    ...(opts.verify ? { verify: opts.verify } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
  };
}

function setup(code: ReferenceSetupCode, message: string): never {
  throw new ReferenceSetupError(code, message);
}

function normalizeOptions(opts: ReferenceOptions): {
  dir: string;
  provider: LlmProvider | null;
  modelId: string;
  maxSteps: number;
  deps: ReferenceDependencies;
} {
  if (!opts || typeof opts !== 'object') setup('INVALID_INPUT', '参考入口必须提供选项对象');
  const dir = typeof opts.dir === 'string' ? resolve(opts.dir) : '';
  if (!dir) setup('INVALID_INPUT', '参考入口必须提供新工程目录');
  if (opts.provider === null ? ![RULE_ID, AUTO_ID].includes(opts.modelId) :
      !opts.provider || typeof opts.provider.complete !== 'function' || [RULE_ID, AUTO_ID].includes(opts.modelId?.trim())) {
    setup('INVALID_INPUT', '参考入口必须提供模型 provider');
  }
  if (typeof opts.modelId !== 'string' || opts.modelId.trim() === '') {
    setup('INVALID_INPUT', '参考入口必须提供非空 modelId');
  }
  const maxSteps = opts.maxSteps ?? 24;
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    setup('INVALID_INPUT', 'maxSteps 必须是正安全整数');
  }
  return {
    dir,
    provider: opts.provider,
    modelId: opts.modelId.trim(),
    maxSteps,
    deps: optionsDependencies(opts),
  };
}

function proposalInput(response: LlmResponse): Check<Record<string, unknown>> {
  if (response.toolCalls.length === 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: '模型直接结束，没有提交唯一一个 eda_wiring 调用',
      },
    };
  }
  if (response.toolCalls.length !== 1) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `模型提交了 ${response.toolCalls.length} 个调用，每轮只允许一个 eda_wiring`,
      },
    };
  }
  const call = response.toolCalls[0]!;
  if (typeof call.id !== 'string' || call.id.trim() === '') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: '模型调用缺少非空调用 ID' } };
  }
  if (call.name !== 'eda_wiring') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: `模型调用了不允许的工具：${call.name}` },
    };
  }
  const input = call.input;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'eda_wiring.input 必须是对象' } };
  }
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'nets') {
    const actual = keys.length > 0 ? keys.join(', ') : '空对象';
    const rawHead = typeof value.__rawHead === 'string' ? `，原文开头 ${value.__rawHead}` : '';
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `eda_wiring.input 只能包含 nets，实际字段为 ${actual}${rawHead}，不能包含 force 等字段`,
      },
    };
  }
  return { ok: true, value };
}

function placementText(placed: Placement[]): string {
  return placed.map((part) =>
    `${part.role}: ${part.designator} ${part.lcsc} ${part.deviceName}；引脚 ` +
    part.pins.map((pin) => `${pin.number}=${pin.name}`).join(', '),
  ).join('\n');
}

function proposalPrompt(placed: Placement[]): LlmMessage[] {
  return [
    {
      role: 'system',
      content: [
        '这是固定 USB-C 参考工作流的局部提案任务。',
        '只提交一个 eda_wiring 调用，input 只能有 nets。',
        '不要提交其他工具、force、结束结果或自然语言执行计划。',
        '四网必须使用下方实际位号和引脚。VBUS_5V 连 USB VBUS 与 2P 的 1 脚；',
        'GND 连 USB GND、2P 的 2 脚和两只 5.1k 电阻的 2 脚；',
        'CC1、CC2 各连 USB 对应 CC 脚与对应电阻的 1 脚。',
        '合法输入形状：{"nets":[{"name":"网络名","pins":["位号.引脚号"]}]}',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `实际器件：\n${placementText(placed)}\n请返回完整的四网提案。`,
    },
  ];
}

function proposalError(response: LlmResponse): ProposalIssue | null {
  const parsed = proposalInput(response);
  return parsed.ok ? null : parsed.error;
}

function responseForCorrection(response: LlmResponse, issue: ProposalIssue): LlmMessage[] {
  const assistant: LlmMessage = {
    role: 'assistant',
    content: response.content ||
      (response.toolCalls.length ? `上次调用：${JSON.stringify(response.toolCalls)}` : ''),
  };
  return [
    assistant,
    {
      role: 'user',
      content: `上次提案不合法：${issue.code}: ${issue.message}。` +
        '请重新返回且只返回一个 eda_wiring 调用。' +
        '必须使用 input={"nets":[...]}，不要包含 powerSymbols、force 或其他字段。',
    },
  ];
}

function topologyIssue(session: SessionHandle, input: Record<string, unknown>): ProposalIssue | null {
  const current = readFlow(session.state.design);
  if (!current.ok) return current.error;
  if (!current.value) return { code: 'WORKFLOW_STATE_INVALID', message: '连线阶段没有可读工作流状态' };
  const checked = nextAction(current.value, { nets: input.nets });
  return checked.ok ? null : checked.error;
}

/**
 * Ask for one local proposal and allow one correction round. The provider may
 * itself perform the existing text-format correction, but the outer reference
 * boundary still caps decisions at two calls.
 */
export async function proposeWiring(
  provider: LlmProvider,
  session: SessionHandle,
  placed: Placement[],
): Promise<{ nets: unknown }> {
  const messages = proposalPrompt(placed);
  let response = await provider.complete(messages, [wiringTool]);
  let issue = proposalError(response);

  if (!issue) {
    const parsed = proposalInput(response);
    if (parsed.ok) issue = topologyIssue(session, parsed.value);
  }

  if (issue) {
    const correction = responseForCorrection(response, issue);
    response = await provider.complete([...messages, ...correction], [wiringTool]);
    issue = proposalError(response);
    if (!issue) {
      const parsed = proposalInput(response);
      if (parsed.ok) issue = topologyIssue(session, parsed.value);
    }
  }

  if (issue) throw new ProposalError(issue);
  const parsed = proposalInput(response);
  if (!parsed.ok) throw new ProposalError(parsed.error);
  return { nets: parsed.value.nets };
}

function recordStep(
  transcript: ReferenceTranscript,
  step: { index: number; tool: string; input: unknown; result: ToolResult; ms: number },
): void {
  transcript.step(
    step.index,
    step.tool,
    step.input,
    step.result.ok,
    step.ms,
    step.result.ok ? step.result.data : step.result.error,
  );
}

function roundFault(code: string, message: string): Check<never> {
  return { ok: false, error: { code, message } };
}

function canonicalNets(value: unknown): string {
  if (!Array.isArray(value)) return JSON.stringify(value);
  const nets = value.map((raw) => {
    const net = raw as { name?: unknown; pins?: unknown };
    return {
      name: net?.name,
      pins: Array.isArray(net?.pins) ? [...net.pins].sort() : net?.pins,
    };
  });
  return JSON.stringify(nets.sort((left, right) => String(left.name).localeCompare(String(right.name))));
}

function expectedSteps(flow:FlowState) {
  return [
  'eda_project',
  'eda_search',
  'eda_check_footprint',
  ...rolesFor(flow.spec).map(()=>'eda_place'),
  'eda_wiring',
  'eda_review',
  'eda_pcb_sync',
  'eda_pcb_outline',
  'eda_pcb_layout',
  'eda_pcb_route',
  'eda_review',
  'eda_fab',
  'local_verify',
  ];
}

/**
 * Re-open one completed round from durable state. Transcript text is used only
 * for start/end and step-order assertions; placements, nets and file hashes
 * come from the full session snapshot.
 */
export async function verifyReferenceRound(opts: {
  dir: string;
  modelId: string;
  verify?: ReferenceVerify;
}): Promise<Check<ReferenceRoundEvidence>> {
  const dir = resolve(opts.dir);
  if (!opts.modelId?.trim()) return roundFault('INVALID_INPUT', '核验轮次需要 modelId');

  let session: Session;
  try {
    session = Session.open(dir);
  } catch (error) {
    return roundFault('WORKFLOW_STATE_INVALID', `无法打开会话：${(error as Error).message}`);
  }
  const read = readFlow(session.state.design);
  if (!read.ok) return read;
  const flow = read.value;
  if (!flow) return roundFault('WORKFLOW_STATE_INVALID', '会话没有参考工作流快照');
  if (flow.status !== 'done' || flow.stage !== 'DONE') {
    return roundFault('WORKFLOW_STATE_INVALID', '参考工作流尚未完成');
  }
  if (flow.modelId !== opts.modelId) {
    return roundFault(
      'WORKFLOW_STATE_INVALID',
      `模型配置变化：会话 ${flow.modelId}，当前 ${opts.modelId}`,
    );
  }
  if (flow.version !== 6+rolesFor(flow.spec).length || flow.nextSeq !== expectedSteps(flow).length) {
    return roundFault(
      'WORKFLOW_STATE_INVALID',
      `终态版本异常：version=${flow.version} nextSeq=${flow.nextSeq}`,
    );
  }
  let approved = referenceSpec();
  if (flow.spec.voltageMv.source === 'user') {
    try { approved = replayInput(dir,flow.taskId); }
    catch { return roundFault('WORKFLOW_STATE_INVALID','Invalid requirement evidence'); }
  }
  if (opts.modelId === AUTO_ID) {
    try { approved.lockedParts = replaySelection(dir,...selectionFlags(approved)); }
    catch { return roundFault('WORKFLOW_STATE_INVALID', 'Invalid selection evidence'); }
    if (rolesFor(approved).some(role => flow.placed[role]?.lcsc !== approved.lockedParts[role])) {
      return roundFault('WORKFLOW_STATE_INVALID', 'Selection mismatch');
    }
  }
  if (JSON.stringify(flow.spec) !== JSON.stringify(approved)) {
    return roundFault('WORKFLOW_STATE_INVALID', '参考规格与 typec-reference/v1 不一致');
  }
  if (!flow.project) return roundFault('WORKFLOW_STATE_INVALID', 'DONE 快照缺少工程身份');

  const design = session.state.design as {
    eda?: {
      sessionId?: unknown;
      projectId?: unknown;
      schematicUuid?: unknown;
      pageUuid?: unknown;
      intent?: { nets?: unknown };
      placed?: Record<string, { designator?: unknown; componentId?: unknown }>;
    };
  } | null;
  const eda = design?.eda;
  if (eda?.projectId !== flow.project.projectId ||
    eda.sessionId !== flow.project.sessionId ||
    eda.schematicUuid !== flow.project.schematicUuid ||
    eda.pageUuid !== flow.project.pageUuid) {
    return roundFault('EDA_PROJECT_MISMATCH', '会话工程身份与工作流快照不一致');
  }
  const requiredNets=expectedNets(flow);
  if(!requiredNets.ok || canonicalNets(requiredNets.value)!==canonicalNets(flow.nets))
    return roundFault('WORKFLOW_STATE_INVALID','保存的引脚网络不符合当前器件和需求');
  const intentNets = eda.intent?.nets;
  if (!Array.isArray(intentNets) || canonicalNets(intentNets) !== canonicalNets(flow.nets)) {
    return roundFault('WORKFLOW_STATE_INVALID', '会话 intent.nets 与工作流快照不一致');
  }

  const placements = rolesFor(approved).map((role) => flow.placed[role]).filter(
    (placement): placement is Placement => Boolean(placement),
  );
  if (placements.length !== rolesFor(approved).length) {
    return roundFault('WORKFLOW_STATE_INVALID', 'DONE 快照缺少完整放置证据');
  }
  for (const placement of placements) {
    const saved = eda.placed?.[placement.componentId];
    if (saved?.componentId !== placement.componentId || saved.designator !== placement.designator) {
      return roundFault('WORKFLOW_STATE_INVALID', `会话缺少 ${placement.designator} 的放置回执`);
    }
  }

  const transcripts = TranscriptStore.list(dir);
  if (transcripts.length !== 1) {
    return roundFault(
      'WORKFLOW_STATE_INVALID',
      `一轮工程必须恰好有一份运行记录，实际 ${transcripts.length} 份`,
    );
  }
  const transcriptPath = transcripts[0]!.file;
  const loaded = TranscriptStore.load(transcriptPath);
  if (loaded.badLines > 0) {
    return roundFault('WORKFLOW_STATE_INVALID', `运行记录含 ${loaded.badLines} 条损坏行`);
  }
  const starts = loaded.events.filter((event) => event.ev === 'run.start');
  const ends = loaded.events.filter((event) => event.ev === 'run.end');
  if (starts.length !== 1 || ends.length !== 1) {
    return roundFault('WORKFLOW_STATE_INVALID', '运行记录必须恰好有一次开始和一次结束');
  }
  const start = starts[0]!;
  const end = ends[0]!;
  if (start.goal !== TYPEC_REFERENCE_TASK || start.model !== opts.modelId) {
    return roundFault('WORKFLOW_STATE_INVALID', '运行记录的目标或模型标识不一致');
  }
  if (resolve(start.dir) !== dir) {
    return roundFault('WORKFLOW_STATE_INVALID', '运行记录目录与核验目录不一致');
  }
  const expected = expectedSteps(flow);
  if (!end.ok || end.steps !== expected.length) {
    return roundFault('WORKFLOW_STATE_INVALID', '运行记录不是预期的成功终态');
  }

  const steps = loaded.events.filter((event) => event.ev === 'step');
  if (steps.length !== expected.length ||
    steps.some((step, index) => step.tool !== expected[index] || !step.ok || step.i !== index)) {
    return roundFault('WORKFLOW_STATE_INVALID', '运行记录的动作顺序、序号或结果不符合参考流程');
  }

  const route=steps.find(s=>s.tool==='eda_pcb_route');
  if((route?.input as {straightExits?:boolean})?.straightExits &&
      !verifiedExits((route?.result as {padExits?:unknown})?.padExits,flow.nets.reduce((n,net)=>n+net.pins.length,0)))
    return roundFault('WORKFLOW_STATE_INVALID','走线出入证据不合格');
  if (!flow.bundle || !flow.files?.length) {
    return roundFault('WORKFLOW_STATE_INVALID', 'DONE 快照缺少制造包或文件摘要');
  }
  const verifier = opts.verify ?? verifyFabFiles;
  let verified: Check<VerifiedFile[]>;
  try {
    verified = await verifier(dir, flow.bundle);
  } catch (error) {
    return roundFault('FAB_FILES_INVALID', `制造文件复核异常：${(error as Error).message}`);
  }
  if (!verified.ok) return verified;
  const normalize = (files: VerifiedFile[]): string => JSON.stringify(
    [...files]
      .map(({ kind, path, bytes, sha256 }) => ({ kind, path, bytes, sha256 }))
      .sort((left, right) => left.kind.localeCompare(right.kind)),
  );
  if (normalize(verified.value) !== normalize(flow.files)) {
    return roundFault('FAB_FILES_INVALID', '当前磁盘文件的路径、字节数或 SHA-256 与快照不一致');
  }

  return {
    ok: true,
    value: {
      taskId: flow.taskId,
      projectId: flow.project.projectId,
      modelId: flow.modelId,
      version: flow.version,
      transcriptPath,
      placements,
      nets: structuredClone(flow.nets),
      files: structuredClone(flow.files),
    },
  };
}

function workflowDependencies(
  session: SessionHandle,
  registry: ReferenceRegistry,
  provider: LlmProvider | null,
  transcript: ReferenceTranscript,
  verify: ReferenceVerify,
): WorkflowDependencies {
  return {
    session,
    journal: session instanceof Session,
    call: (name, input, ctx) => registry.call(name, input, ctx),
    propose: async (placed) => {
      if (provider) return proposeWiring(provider, session, placed);
      const flow = readFlow(session.state.design);
      if (!flow.ok || flow.value?.stage !== 'WIRE') throw new Error('Missing WIRE snapshot');
      const nets = expectedNets(flow.value);
      if (!nets.ok) throw new ProposalError(nets.error);
      return { nets: nets.value };
    },
    verify,
    record: (step) => recordStep(transcript, step),
  };
}

/**
 * Run one newly-created fixed Type-C reference workflow.
 *
 * Production binds the real file verifier by default. Tests may inject a fake
 * verifier without creating an EDA session or touching the editor.
 */
export async function runTypecReference(opts: ReferenceOptions): Promise<RunResult> {
  const normalized = normalizeOptions(opts);
  if (opts.structured && (opts.goal!==undefined || normalized.modelId!==AUTO_ID))
    setup('INVALID_INPUT','结构化需求须独立使用自动选型');
  const compiled=opts.structured?compilePower(opts.structured.input,opts.structured.prior):undefined;
  const deps = normalized.deps;
  const verify = deps.verify ?? verifyFabFiles;

  let session: SessionHandle;
  if (deps.session) {
    session = deps.session;
  } else {
    if (!existsSync(normalized.dir) || !existsSync(join(normalized.dir, '.wish', 'session.json'))) {
      try {
        session = Session.create(normalized.dir);
      } catch (error) {
        setup('WORKFLOW_IO_FAILED', `无法创建参考会话：${(error as Error).message}`);
      }
    } else {
      setup(
        'INVALID_INPUT',
        `参考入口要求新的工程目录；已有会话：${normalized.dir}。请使用新的目录，不要混入旧批次`,
      );
    }
  }

  const existing = readFlow(session.state.design);
  if (!existing.ok) setup('WORKFLOW_STATE_INVALID', existing.error.message);
  if (existing.ok && existing.value) {
    setup(
      'INVALID_INPUT',
      `参考入口要求新的工作流；目录已有任务 ${existing.value.taskId}。请使用新的目录`,
    );
  }

  const taskId = deps.taskId ?? randomUUID();
  if (opts.goal !== undefined && normalized.modelId !== AUTO_ID) setup('INVALID_INPUT','需要自动选型');
  if(compiled) writeFileSync(join(normalized.dir,'requirements.json'),JSON.stringify({
    ...compiled.evidence,taskId,sourceDigest:opts.structured?.sourceDigest,workflow:'power/v1'
  },null,2),{flag:'wx'});
  const initial = createFlow({
    taskId,
    modelId: normalized.modelId,
    spec: compiled ? compiled.evidence.spec : opts.goal !== undefined ? await prepareInput(normalized.dir,opts.goal,taskId) :
      normalized.modelId === AUTO_ID ? { ...referenceSpec(), lockedParts: {} } : referenceSpec(),
    maxSteps: normalized.maxSteps,
  });
  if (!initial.ok) setup('INVALID_INPUT', initial.error.message);

  const registry = deps.registry ?? createRegistry();
  const transcript = deps.transcript ?? new TranscriptStore(normalized.dir);
  try {
    transcript.start(TYPEC_REFERENCE_TASK, normalized.modelId, normalized.dir);
  } catch (error) {
    setup('WORKFLOW_IO_FAILED', `无法创建运行记录：${(error as Error).message}`);
  }

  let result: RunResult;
  try {
    result = await runWorkflow(
      initial.value,
      { ...workflowDependencies(session, registry, normalized.provider, transcript, verify),
        select: normalized.modelId === AUTO_ID ? id => discover(id, normalized.dir,...selectionFlags(initial.value.spec)) : undefined },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = {
      ok: false,
      steps: [],
      summary: `WORKFLOW_IO_FAILED: ${message}`,
      failedAt: 'entry',
    };
  }

  try {
    // Never overwrite the last durable pending/receipt snapshot after an I/O failure.
    if (result.ok || !result.summary.startsWith('WORKFLOW_IO_FAILED')) session.save();
  } catch (error) {
    result = {
      ...result,
      ok: false,
      summary: `WORKFLOW_IO_FAILED: 最终会话保存失败：${(error as Error).message}`,
      ...(result.failedAt ? {} : { failedAt: 'save' }),
    };
  }

  try {
    transcript.end(result.ok, result.summary, result.failedAt);
  } catch (error) {
    return {
      ...result,
      ok: false,
      summary: `WORKFLOW_IO_FAILED: 运行记录结束失败：${(error as Error).message}`,
      failedAt: result.failedAt ?? 'record',
    };
  }
  return result;
}
