import type { ToolResult } from './types.ts';
import type { PinNet } from '../lceda/schematic-netlist.ts';
import type { FabBundle, FabFileRef } from './delivery.ts';
import { currentFab } from './delivery.ts';
import { routingState } from './workflow-checks.ts';

import {closeCaps} from '../kernel/layout/regulator.ts';
import {baseRoles,powerPlan,type PowerRole} from '../design/recipes/power-plan.ts';
export const ROLES=baseRoles;
export type Role=PowerRole;
export function rolesFor(spec: SpecV1): readonly Role[] {
  return powerPlan(spec).roles;
}

export const STAGES = [
  'PROJECT',
  'SEARCH',
  'FOOTPRINT',
  'PLACE',
  'WIRE',
  'SCH_REVIEW',
  'SYNC',
  'OUTLINE',
  'LAYOUT',
  'ROUTE',
  'PCB_REVIEW',
  'FAB',
  'VERIFY',
  'DONE',
] as const;
export type Stage = typeof STAGES[number];
export type ActiveStage = Exclude<Stage, 'DONE'>;

export type Source = 'user' | 'rule' | 'assumption' | 'unknown';
export type Fact<T> =
  | { value: T; source: Exclude<Source, 'unknown'> }
  | { value: null; source: 'unknown' };

export type SpecV1 = {
  version: 1;
  task: 'usb_c_power_sink';
  voltageMv: Fact<number>;
  currentMa: Fact<number>;
  auxMa?: {value:number;source:'user'};
  regulatedMv?: {value:3300;source:"user"};
  filterCap?: {value:true;source:"user"};
  indicator?: {value:true;source:"user"};
  dataTransfer: Fact<boolean>;
  powerDelivery: Fact<boolean>;
  output: Fact<'header_2p'>;
  lockedParts: Partial<Record<Role, string>>;
  preferences: Array<'compact' | 'hand_soldering'>;
};

export type Placement = {
  role: Role;
  lcsc: string;
  deviceName: string;
  componentId: string;
  designator: string;
  pins: Array<{ number: string; name: string }>;
};

export type Project = {
  projectId: string;
  sessionId: string;
  schematicUuid: string;
  pageUuid: string;
};

export type VerifiedFile = FabFileRef & { sha256: string };

export type Stamp = { seq: number; version: number };
export type Action = {
  stage: ActiveStage;
  tool: string;
  input: Record<string, unknown>;
  role?: Role;
};
export type Pending = Stamp & { action: Action };
export type Fault = { code: string; message: string };

export type FlowState = {
  schema: 1;
  taskId: string;
  modelId: string;
  spec: SpecV1;
  status: 'running' | 'blocked' | 'done';
  stage: Stage;
  version: number;
  nextSeq: number;
  maxSteps: number;
  project?: Project;
  pcbUuid?: string;
  placed: Partial<Record<Role, Placement>>;
  nets: PinNet[];
  evidence: Partial<Record<ActiveStage, Stamp>>;
  pending?: Pending;
  fault?: Fault;
  bundle?: FabBundle;
  files?: VerifiedFile[];
};

export type Receipt = Stamp & { result: ToolResult; project?: Project };
export type Check<T> =
  | { ok: true; value: T }
  | { ok: false; error: Fault };
export type Start = {
  taskId: string;
  modelId: string;
  spec: SpecV1;
  maxSteps: number;
};

export const ACTIVE_STAGES = STAGES.filter((stage): stage is ActiveStage => stage !== 'DONE');
export const TOOL_BY_STAGE: Readonly<Record<ActiveStage, string>> = Object.freeze({
  PROJECT: 'eda_project',
  SEARCH: 'eda_search',
  FOOTPRINT: 'eda_check_footprint',
  PLACE: 'eda_place',
  WIRE: 'eda_wiring',
  SCH_REVIEW: 'eda_review',
  SYNC: 'eda_pcb_sync',
  OUTLINE: 'eda_pcb_outline',
  LAYOUT: 'eda_pcb_layout',
  ROUTE: 'eda_pcb_route',
  PCB_REVIEW: 'eda_review',
  FAB: 'eda_fab',
  VERIFY: 'local_verify',
});
const REQUIRED_FAB_KINDS = ['gerber', 'bom', 'pickplace'] as const;
const PREFERENCES = new Set(['compact', 'hand_soldering']);
const SOURCES = new Set(['user', 'rule', 'assumption', 'unknown']);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function nonNegativeSafe(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function verifiedExits(value:unknown,minimum:number) {
  const audit=record(value);
  return !!audit && positiveSafe(audit.checked) && audit.checked>=minimum &&
    audit.unknown===0 && Array.isArray(audit.diagonal) && audit.diagonal.length===0;
}

function positiveSafe(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validRole(value: unknown): value is Role {
  return value === 'aux' || value === 'led' || value === 'limit' || value === 'ldo' || value === 'outCap' || value === 'filterCap' || typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

function validActiveStage(value: unknown): value is ActiveStage {
  return typeof value === 'string' && (ACTIVE_STAGES as readonly string[]).includes(value);
}

function validStage(value: unknown): value is Stage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

function fault(code: string, message: string): Check<never> {
  return { ok: false, error: { code, message } };
}

function validateFact(
  value: unknown,
  expected: 'number' | 'boolean' | 'header_2p',
  path: string,
): string | null {
  const fact = record(value);
  if (!fact) return `${path} 必须是事实对象`;
  if (!SOURCES.has(String(fact.source))) return `${path}.source 非法`;
  if (fact.source === 'unknown') {
    return fact.value === null ? null : `${path}.value 在 source=unknown 时必须为 null`;
  }
  if (fact.value === null) return `${path}.value 不能为 null`;
  if (expected === 'number' && !positiveSafe(fact.value)) return `${path}.value 必须是正安全整数`;
  if (expected === 'boolean' && typeof fact.value !== 'boolean') return `${path}.value 必须是布尔值`;
  if (expected === 'header_2p' && fact.value !== 'header_2p') return `${path}.value 必须是 header_2p`;
  return null;
}

export function validateSpec(value: unknown): Check<SpecV1> {
  const spec = record(value);
  if (!spec) return fault('INVALID_INPUT', 'spec 必须是对象');
  if (spec.version !== 1) return fault('INVALID_INPUT', 'spec.version 必须是 1');
  if (spec.task !== 'usb_c_power_sink') return fault('INVALID_INPUT', 'spec.task 非法');

  for (const [key, expected] of [
    ['voltageMv', 'number'],
    ['currentMa', 'number'],
    ['dataTransfer', 'boolean'],
    ['powerDelivery', 'boolean'],
    ['output', 'header_2p'],
  ] as const) {
    const issue = validateFact(spec[key], expected, `spec.${key}`);
    if (issue) return fault('INVALID_INPUT', issue);
  }

  const regulated = record(spec.regulatedMv);
  if (spec.regulatedMv !== undefined && (regulated?.value!==3300 || regulated.source!=='user' ||
      Object.keys(regulated).length!==2 || record(spec.currentMa)?.source!=='user' ||
      Number(record(spec.currentMa)?.value)+(spec.indicator?4:0)>100)) return fault('INVALID_INPUT','Invalid regulated load');
  const aux=record(spec.auxMa);
  if(spec.auxMa!==undefined && (!regulated || !aux || !positiveSafe(aux.value) || aux.source!=='user' ||
      Object.keys(aux).length!==2 || Number(aux.value)+Number(record(spec.currentMa)?.value)+(spec.indicator?4:0)>100))
    return fault('INVALID_INPUT','Invalid auxiliary power budget');
  const cap = record(spec.filterCap);
  if (spec.filterCap !== undefined && (cap?.value !== true || cap.source !== 'user' ||
      Object.keys(cap).length !== 2)) return fault('INVALID_INPUT','Invalid filter request');
  const indicator = record(spec.indicator);
  if (spec.indicator !== undefined && (indicator?.value !== true || indicator.source !== 'user' ||
      Object.keys(indicator).length !== 2)) return fault('INVALID_INPUT','Invalid indicator request');
  const locked = record(spec.lockedParts);
  if (!locked) return fault('INVALID_INPUT', 'spec.lockedParts 必须是对象');
  for (const [role, part] of Object.entries(locked)) {
    if (!validRole(role) || (!aux && role==="aux") || (!regulated && (role==='ldo' || role==='outCap' || (!cap && role==='filterCap'))) || (!indicator && (role === "led" || role === "limit"))) return fault('INVALID_INPUT', `spec.lockedParts.${role} 不是合法角色`);
    if (part !== undefined && (typeof part !== 'string' || !/^C\d+$/.test(part))) {
      return fault('INVALID_INPUT', `spec.lockedParts.${role} 必须是精确大写 C 码`);
    }
  }

  if (!Array.isArray(spec.preferences)) {
    return fault('INVALID_INPUT', 'spec.preferences 必须是数组');
  }
  for (let index = 0; index < spec.preferences.length; index++) {
    if (typeof spec.preferences[index] !== 'string' || !PREFERENCES.has(spec.preferences[index] as string)) {
      return fault('INVALID_INPUT', `spec.preferences[${index}] 非法`);
    }
  }
  return { ok: true, value: structuredClone(spec) as SpecV1 };
}

function validateProject(value: unknown): boolean {
  const project = record(value);
  return Boolean(project &&
    nonEmpty(project.projectId) &&
    nonEmpty(project.sessionId) &&
    nonEmpty(project.schematicUuid) &&
    nonEmpty(project.pageUuid));
}

function validatePlacement(value: unknown, role: Role): boolean {
  const placement = record(value);
  if (!placement ||
    placement.role !== role ||
    !nonEmpty(placement.lcsc) ||
    !/^C\d+$/.test(placement.lcsc) ||
    !nonEmpty(placement.deviceName) ||
    !nonEmpty(placement.componentId) ||
    !nonEmpty(placement.designator) ||
    !Array.isArray(placement.pins) ||
    placement.pins.length === 0) return false;
  return placement.pins.every((pin) => {
    const item = record(pin);
    return Boolean(item && nonEmpty(item.number) && typeof item.name === 'string');
  });
}

function validatePinNets(value: unknown): boolean {
  return Array.isArray(value) && value.every((net) => {
    const item = record(net);
    return Boolean(item &&
      nonEmpty(item.name) &&
      Array.isArray(item.pins) &&
      item.pins.length > 0 &&
      item.pins.every(nonEmpty));
  });
}

function validStamp(value: unknown): value is Stamp {
  const stamp = record(value);
  return Boolean(stamp && nonNegativeSafe(stamp.seq) && nonNegativeSafe(stamp.version));
}

function validateBundle(value: unknown): boolean {
  const bundle = record(value);
  const gate = record(bundle?.gate);
  if (!bundle || gate?.ok !== true || !Array.isArray(bundle.files)) return false;
  const kinds = new Set<string>();
  const paths = new Set<string>();
  for (const raw of bundle.files) {
    const file = record(raw);
    if (!file ||
      !['gerber', 'bom', 'pickplace'].includes(String(file.kind)) ||
      !nonEmpty(file.path) ||
      !positiveSafe(file.bytes) ||
      kinds.has(String(file.kind)) ||
      paths.has(file.path)) return false;
    kinds.add(String(file.kind));
    paths.add(file.path);
  }
  return REQUIRED_FAB_KINDS.every((kind) => kinds.has(kind));
}

function validateVerifiedFiles(value: unknown, bundle: unknown): boolean {
  if (!Array.isArray(value) || value.length !== REQUIRED_FAB_KINDS.length) return false;
  const refs = record(bundle)?.files;
  if (!Array.isArray(refs)) return false;
  const kinds = new Set<string>();
  for (const raw of value) {
    const file = record(raw);
    if (!file ||
      !['gerber', 'bom', 'pickplace'].includes(String(file.kind)) ||
      !nonEmpty(file.path) ||
      !positiveSafe(file.bytes) ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      kinds.has(String(file.kind))) return false;
    const reference = refs.find((candidate) => {
      const item = record(candidate);
      return item?.kind === file.kind;
    });
    const expected = record(reference);
    if (!expected || expected.path !== file.path || expected.bytes !== file.bytes) return false;
    kinds.add(String(file.kind));
  }
  return REQUIRED_FAB_KINDS.every((kind) => kinds.has(kind));
}

export function validateFlow(value: unknown): Check<FlowState> {
  const state = record(value);
  if (!state) return fault('WORKFLOW_STATE_INVALID', 'workflow 必须是对象');
  if (state.schema !== 1) {
    return fault('WORKFLOW_STATE_INVALID', `未知 workflow schema：${String(state.schema)}`);
  }
  if (!nonEmpty(state.taskId) || !nonEmpty(state.modelId)) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow 缺少 taskId 或 modelId');
  }
  const spec = validateSpec(state.spec);
  if (!spec.ok) return fault('WORKFLOW_STATE_INVALID', spec.error.message);
  if (!['running', 'blocked', 'done'].includes(String(state.status))) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow.status 非法');
  }
  if (!validStage(state.stage)) return fault('WORKFLOW_STATE_INVALID', 'workflow.stage 非法');
  for (const [key, positive] of [['version', false], ['nextSeq', false], ['maxSteps', true]] as const) {
    const candidate = state[key];
    const valid = positive ? positiveSafe(candidate) : nonNegativeSafe(candidate);
    if (!valid) return fault('WORKFLOW_STATE_INVALID', `workflow.${key} 非法`);
  }

  if (state.project !== undefined && !validateProject(state.project)) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow.project 非法');
  }
  if (state.pcbUuid !== undefined && !nonEmpty(state.pcbUuid)) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow.pcbUuid 非法');
  }

  const placed = record(state.placed);
  if (!placed) return fault('WORKFLOW_STATE_INVALID', 'workflow.placed 必须是对象');
  for (const [role, placement] of Object.entries(placed)) {
    if (placement !== undefined && (!validRole(role) || !rolesFor(spec.value).includes(role) || !validatePlacement(placement, role))) {
      return fault('WORKFLOW_STATE_INVALID', `workflow.placed.${role} 非法`);
    }
  }
  if (!validatePinNets(state.nets)) return fault('WORKFLOW_STATE_INVALID', 'workflow.nets 非法');

  const evidence = record(state.evidence);
  if (!evidence) return fault('WORKFLOW_STATE_INVALID', 'workflow.evidence 必须是对象');
  for (const [stage, stamp] of Object.entries(evidence)) {
    if (!validActiveStage(stage) || !validStamp(stamp) ||
      stamp.seq >= state.nextSeq || stamp.version > state.version) {
      return fault('WORKFLOW_STATE_INVALID', `workflow.evidence.${stage} 非法`);
    }
  }

  if (state.pending !== undefined) {
    const pending = record(state.pending);
    const action = record(pending?.action);
    if (!pending || !validStamp(pending) ||
      pending.seq >= state.nextSeq ||
      pending.version > state.version ||
      pending.seq !== state.nextSeq - 1 ||
      !action ||
      !validActiveStage(action.stage) ||
      action.stage !== state.stage ||
      Object.prototype.hasOwnProperty.call(evidence, action.stage) ||
      !nonEmpty(action.tool) ||
      !record(action.input) ||
      (action.role !== undefined && !validRole(action.role))) {
      return fault('WORKFLOW_STATE_INVALID', 'workflow.pending 非法');
    }
  }
  if (state.fault !== undefined) {
    const issue = record(state.fault);
    if (!issue || !nonEmpty(issue.code) || !nonEmpty(issue.message)) {
      return fault('WORKFLOW_STATE_INVALID', 'workflow.fault 非法');
    }
  }
  if (state.bundle !== undefined && !validateBundle(state.bundle)) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow.bundle 非法');
  }
  if (state.files !== undefined && !validateVerifiedFiles(state.files, state.bundle)) {
    return fault('WORKFLOW_STATE_INVALID', 'workflow.files 非法');
  }

  const done = state.status === 'done';
  if (done !== (state.stage === 'DONE')) {
    return fault('WORKFLOW_STATE_INVALID', 'status=done 与 stage=DONE 必须同时出现');
  }
  if (state.status === 'blocked' && !state.fault) {
    return fault('WORKFLOW_STATE_INVALID', 'blocked 状态缺少 fault');
  }
  if (state.status === 'running' && state.fault) {
    return fault('WORKFLOW_STATE_INVALID', 'running 状态不应携带 fault');
  }
  if (done) {
    if (state.pending || state.fault) {
      return fault('WORKFLOW_STATE_INVALID', 'DONE 状态不能有 pending 或 fault');
    }
    if (!ACTIVE_STAGES.every((stage) => validStamp(evidence[stage]))) {
      return fault('WORKFLOW_STATE_INVALID', 'DONE 状态缺少完整阶段证据');
    }
    const fab = evidence.FAB!;
    const verify = evidence.VERIFY!;
    if (fab.version !== state.version || verify.version !== state.version) {
      return fault('WORKFLOW_STATE_INVALID', 'FAB 与 VERIFY 证据必须属于当前版本');
    }
    if (!state.bundle || !state.files || state.files.length !== REQUIRED_FAB_KINDS.length) {
      return fault('WORKFLOW_STATE_INVALID', 'DONE 状态缺少当前制造包或文件核验');
    }
  }

  return { ok: true, value: structuredClone(state) as FlowState };
}

export function createFlow(start: Start): Check<FlowState> {
  if (!record(start)) return fault('INVALID_INPUT', 'start 必须是对象');
  if (!nonEmpty(start.taskId) || !nonEmpty(start.modelId)) {
    return fault('INVALID_INPUT', 'taskId 和 modelId 必须是非空字符串');
  }
  if (!positiveSafe(start.maxSteps)) return fault('INVALID_INPUT', 'maxSteps 必须是正安全整数');
  const spec = validateSpec(start.spec);
  if (!spec.ok) return { ok: false, error: { code: 'INVALID_INPUT', message: spec.error.message } };
  return {
    ok: true,
    value: {
      schema: 1,
      taskId: start.taskId,
      modelId: start.modelId,
      spec: spec.value,
      status: 'running',
      stage: 'PROJECT',
      version: 0,
      nextSeq: 0,
      maxSteps: start.maxSteps,
      placed: {},
      nets: [],
      evidence: {},
    },
  };
}

export function readFlow(design: unknown): Check<FlowState | null> {
  if (design === null || design === undefined) return { ok: true, value: null };
  const value = record(design);
  if (!value) return fault('WORKFLOW_STATE_INVALID', 'design 必须是对象');
  if (!Object.prototype.hasOwnProperty.call(value, 'workflow')) return { ok: true, value: null };
  return validateFlow(value.workflow);
}

export function attachFlow(design: unknown, state: FlowState): Record<string, unknown> {
  const checked = validateFlow(state);
  if (!checked.ok) throw new Error(`${checked.error.code}: ${checked.error.message}`);
  const base = design === null || design === undefined
    ? {}
    : record(design);
  if (!base) throw new Error('WORKFLOW_STATE_INVALID: design 必须是对象');
  return { ...structuredClone(base), workflow: structuredClone(checked.value) };
}

const VERSIONED_STAGES = new Set<ActiveStage>([
  'PROJECT',
  'PLACE',
  'WIRE',
  'SYNC',
  'OUTLINE',
  'LAYOUT',
  'ROUTE',
]);

function missingEvidence(state: FlowState): ActiveStage[] {
  const current = STAGES.indexOf(state.stage);
  return ACTIVE_STAGES
    .filter((stage) => STAGES.indexOf(stage) < current)
    .filter((stage) => !state.evidence[stage]);
}

function preconditionError(state: FlowState): Fault | null {
  if (state.stage !== 'PROJECT' && !state.project) {
    return { code: 'WORKFLOW_EVIDENCE_MISSING', message: '工程阶段之后必须绑定完整工程身份' };
  }
  if ((state.stage === 'OUTLINE' || state.stage === 'LAYOUT' ||
    state.stage === 'ROUTE' || state.stage === 'PCB_REVIEW' ||
    state.stage === 'FAB' || state.stage === 'VERIFY') && !state.pcbUuid) {
    return { code: 'WORKFLOW_EVIDENCE_MISSING', message: 'PCB 同步后的阶段必须绑定 PCB UUID' };
  }
  if (['WIRE', 'SCH_REVIEW', 'SYNC', 'OUTLINE', 'LAYOUT', 'ROUTE', 'PCB_REVIEW', 'FAB', 'VERIFY']
    .includes(state.stage) && rolesFor(state.spec).some((role) => !state.placed[role])) {
    return { code: 'WORKFLOW_EVIDENCE_MISSING', message: '连线之前必须先确认全部器件实例' };
  }
  if (['SCH_REVIEW', 'SYNC', 'OUTLINE', 'LAYOUT', 'ROUTE', 'PCB_REVIEW', 'FAB', 'VERIFY']
    .includes(state.stage) && state.nets.length === 0) {
    return { code: 'WORKFLOW_EVIDENCE_MISSING', message: '原理图审查之前必须保存已验证网表' };
  }
  if (state.stage === 'VERIFY') {
    const fab = state.evidence.FAB;
    if (!fab || fab.version !== state.version || !state.bundle) {
      return { code: 'WORKFLOW_EVIDENCE_MISSING', message: 'VERIFY 前必须存在当前版本的制造包' };
    }
  }
  return null;
}

function invalidateFrom(state: FlowState, earliest: ActiveStage): void {
  const from = STAGES.indexOf(earliest);
  for (const stage of ACTIVE_STAGES) {
    if (STAGES.indexOf(stage) >= from) delete state.evidence[stage];
  }
  const downstream = (stage: ActiveStage): boolean => STAGES.indexOf(stage) >= from;
  if (downstream('PLACE')) state.pending = undefined;
  if (downstream('WIRE')) state.nets = [];
  if (downstream('SYNC')) state.pcbUuid = undefined;
  if (downstream('FAB')) {
    state.bundle = undefined;
    state.files = undefined;
  }
}

/**
 * 写入一次外部动作的登记。这里只做纯状态检查与失效，不执行动作。
 */
export function begin(state: FlowState, action: Action): Check<FlowState> {
  const checked = validateFlow(state);
  if (!checked.ok) return checked;
  const current = checked.value;
  if (current.status !== 'running') {
    return fault('WORKFLOW_ACTION_DENIED', '只有 running 状态可以登记动作');
  }
  if (current.pending) {
    return fault('WORKFLOW_RECONCILE_REQUIRED', '存在未结动作，读回核对前不能再写入');
  }
  if (current.nextSeq >= current.maxSteps) {
    return fault('WORKFLOW_BUDGET_EXCEEDED', '步骤预算已用尽');
  }
  if (current.stage === 'DONE' || action.stage !== current.stage) {
    return fault('WORKFLOW_ACTION_DENIED', '动作阶段与当前阶段不符');
  }
  if (TOOL_BY_STAGE[action.stage] !== action.tool) {
    return fault('WORKFLOW_ACTION_DENIED', `阶段 ${action.stage} 只允许 ${TOOL_BY_STAGE[action.stage]}`);
  }

  const missing = missingEvidence(current);
  if (missing.length > 0) {
    return fault('WORKFLOW_EVIDENCE_MISSING', `缺少前序阶段证据：${missing.join(', ')}`);
  }
  const pre = preconditionError(current);
  if (pre) return { ok: false, error: pre };

  if (action.stage === 'PLACE') {
    if (!action.role) return fault('WORKFLOW_ACTION_DENIED', 'PLACE 必须指定角色');
    const expectedRole = rolesFor(current.spec).find((role) => !current.placed[role]);
    if (!expectedRole || action.role !== expectedRole) {
      return fault('WORKFLOW_ACTION_DENIED', `下一个 PLACE 角色必须是 ${expectedRole ?? '无'}`);
    }
  } else if (action.role !== undefined) {
    return fault('WORKFLOW_ACTION_DENIED', '只有 PLACE 可以携带 role');
  }

  const next = structuredClone(current);
  const earliest =
    action.stage === 'PROJECT' || action.stage === 'PLACE' ? action.stage :
    action.stage === 'WIRE' ? 'WIRE' :
    action.stage === 'SYNC' ? 'SYNC' :
    action.stage === 'OUTLINE' || action.stage === 'LAYOUT' || action.stage === 'ROUTE'
      ? action.stage :
    action.stage === 'FAB' ? 'FAB' :
    null;
  if (earliest) invalidateFrom(next, earliest);
  if (action.stage === 'PROJECT') {
    next.project = undefined;
    next.pcbUuid = undefined;
    next.placed = {};
    next.nets = [];
  }
  if (VERSIONED_STAGES.has(action.stage)) next.version += 1;

  const seq = next.nextSeq;
  next.nextSeq += 1;
  next.pending = {
    seq,
    version: next.version,
    action: {
      stage: action.stage,
      tool: action.tool,
      input: structuredClone(action.input),
      ...(action.role ? { role: action.role } : {}),
    },
  };

  const after = validateFlow(next);
  return after;
}

export function block(state: FlowState, error: Fault): FlowState {
  const next = structuredClone(state);
  next.status = 'blocked';
  next.fault = { code: error.code, message: error.message };
  return next;
}

function evidenceMissing(message: string): Check<never> {
  return fault('WORKFLOW_EVIDENCE_MISSING', message);
}

function emptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length === 0;
}

function emptyOrMissingArray(value: unknown): boolean {
  return value === undefined || emptyArray(value);
}

function requiredNets(value: unknown): PinNet[] | null {
  if (!Array.isArray(value)) return null;
  const nets = value.map((raw) => {
    const net = record(raw);
    if (!net || !nonEmpty(net.name) || !Array.isArray(net.pins) ||
      net.pins.length === 0 || !net.pins.every(nonEmpty)) return null;
    return { name: net.name, pins: [...net.pins] as string[] };
  });
  return nets.every((net): net is PinNet => net !== null) ? nets : null;
}

function reviewedSuccessfully(data: Record<string, unknown>, scope: 'sch' | 'pcb', count:number): boolean {
  if (data.scope !== scope ||
    (data.verdict !== 'pass' && data.verdict !== 'warn') ||
    !emptyArray(data.mustFix) ||
    !emptyArray(data.blocked)) return false;
  if (scope === 'sch') {
    const schematic = record(data.schematic);
    const erc = record(schematic?.erc);
    return schematic?.components === count &&
      erc?.errors === 0 &&
      emptyArray(schematic?.singlePinNets);
  }
  const pcb = record(data.pcb);
  const drc = record(pcb?.drc);
  return pcb?.hasOutline === true &&
    drc?.source === 'official' &&
    drc?.errors === 0;
}

function finish(
  state: FlowState,
  pending: Pending,
  nextStage: Stage,
  stampStage: ActiveStage | null = pending.action.stage,
  patch: Partial<FlowState> = {},
): Check<FlowState> {
  const next = {
    ...structuredClone(state),
    ...structuredClone(patch),
  } as FlowState;
  next.pending = undefined;
  next.stage = nextStage;
  if (stampStage) next.evidence[stampStage] = { seq: pending.seq, version: pending.version };
  return validateFlow(next);
}

/**
 * 校验真实回执并推进状态。失败时不修改传入状态，由调用方决定是否 block。
 */
export function settle(state: FlowState, receipt: Receipt): Check<FlowState> {
  const checked = validateFlow(state);
  if (!checked.ok) return checked;
  const current = checked.value;
  if (current.status !== 'running') return fault('WORKFLOW_ACTION_DENIED', '只有 running 状态可以结算回执');
  const pending = current.pending;
  if (!pending) return fault('WORKFLOW_RECEIPT_MISMATCH', '当前没有待结算动作');
  if (pending.action.stage !== current.stage ||
    pending.action.tool !== TOOL_BY_STAGE[current.stage]) {
    return fault('WORKFLOW_RECEIPT_MISMATCH', '待决动作与当前阶段不一致');
  }
  if (receipt.seq !== pending.seq || receipt.version !== pending.version) {
    return fault('WORKFLOW_RECEIPT_MISMATCH', '回执序号或版本与登记不符');
  }
  if (!receipt.result.ok) {
    const error = receipt.result.error;
    return {
      ok: false,
      error: { code: error.code || 'WORKFLOW_EVIDENCE_MISSING', message: error.message || '工具调用失败' },
    };
  }

  const roles = rolesFor(current.spec);
  const data = record(receipt.result.data);
  if (!data) return evidenceMissing('成功回执缺少 data 对象');

  switch (current.stage) {
    case 'PROJECT': {
      if (data.isolated !== true || data.reused !== false || !receipt.project) {
        return evidenceMissing('PROJECT 必须是 isolated=true、reused=false 并返回完整工程身份');
      }
      if (!validateProject(receipt.project) ||
        data.projectId !== receipt.project.projectId ||
        data.sessionId !== receipt.project.sessionId) {
        return evidenceMissing('PROJECT 回执与保存的工程身份不一致');
      }
      return finish(current, pending, 'SEARCH', 'PROJECT', { project: structuredClone(receipt.project) });
    }
    case 'SEARCH': {
      const expected = [...new Set(roles.map((role) => current.spec.lockedParts[role]).filter(nonEmpty))];
      if (expected.length !== powerPlan(current.spec).uniqueParts || !Array.isArray(data.devices)) {
        return evidenceMissing('SEARCH 未返回官方 devices 数组');
      }
      const found = new Set(data.devices.map((device) => record(device)?.lcsc).filter(nonEmpty));
      if (!expected.every((part) => found.has(part))) {
        return evidenceMissing(`SEARCH 未覆盖指定料号：${expected.filter((part) => !found.has(part)).join(', ')}`);
      }
      return finish(current, pending, 'FOOTPRINT');
    }
    case 'FOOTPRINT': {
      const expected = [...new Set(roles.map((role) => current.spec.lockedParts[role]).filter(nonEmpty))];
      if (data.checked !== powerPlan(current.spec).uniqueParts || !Array.isArray(data.usable) ||
        !emptyArray(data.blocked) || !emptyArray(data.errors)) {
        return evidenceMissing('FOOTPRINT 必须检查全部料号且 blocked/errors 为空');
      }
      const usable = [...new Set(data.usable.filter(nonEmpty))];
      if (usable.length !== expected.length || !expected.every((part) => usable.includes(part))) {
        return evidenceMissing('FOOTPRINT usable 集合与指定料号不一致');
      }
      return finish(current, pending, 'PLACE');
    }
    case 'PLACE': {
      const role = pending.action.role;
      if (!role || !validatePlacement({ ...data, role }, role)) {
        return evidenceMissing(`PLACE ${role ?? '?'} 缺少真实实例、位号或引脚`);
      }
      if (data.lcsc !== current.spec.lockedParts[role]) {
        return evidenceMissing(`PLACE ${role} 的料号与锁定需求不一致`);
      }
      const pinNumbers = data.pins.map((pin) => record(pin)?.number);
      if (new Set(pinNumbers).size !== pinNumbers.length || !pinNumbers.every(nonEmpty)) {
        return evidenceMissing(`PLACE ${role} 的引脚号必须非空且不重复`);
      }
      const other = roles.filter((candidate) => candidate !== role)
        .map((candidate) => current.placed[candidate])
        .filter((placement): placement is Placement => Boolean(placement));
      if (other.some((placement) =>
        placement.componentId === data.componentId ||
        placement.designator === data.designator)) {
        return evidenceMissing('PLACE 的组件 ID 和位号必须在全部角色中唯一');
      }
      const placed = {
        ...structuredClone(current.placed),
        [role]: {
          role,
          lcsc: data.lcsc,
          deviceName: data.deviceName,
          componentId: data.componentId,
          designator: data.designator,
          pins: structuredClone(data.pins),
        } as Placement,
      };
      const allPlaced = roles.every((candidate) => placed[candidate]);
      return finish(current, pending, allPlaced ? 'WIRE' : 'PLACE', allPlaced ? 'PLACE' : null, {
        placed,
      });
    }
    case 'WIRE': {
      const inputNets = requiredNets(pending.action.input.nets);
      if (!inputNets ||
        data.wiringVerified !== true ||
        !emptyArray(data.issues) ||
        !emptyOrMissingArray(data.unresolved) ||
        !emptyOrMissingArray(data.singlePinNets)) {
        return evidenceMissing('WIRE 必须逐引脚验证通过，且 issues/unresolved/singlePinNets 为空');
      }
      return finish(current, pending, 'SCH_REVIEW', 'WIRE', { nets: inputNets });
    }
    case 'SCH_REVIEW': {
      if (pending.action.input.scope !== 'sch' || !reviewedSuccessfully(data, 'sch',roles.length)) {
        return evidenceMissing('SCH_REVIEW 未通过官方原理图审查条件');
      }
      return finish(current, pending, 'SYNC');
    }
    case 'SYNC': {
      const expected = new Set(Object.values(current.placed).map((placement) => placement!.designator));
      const actual = Array.isArray(data.designators)
        ? new Set(data.designators.filter(nonEmpty))
        : new Set<string>();
      if (data.netSource !== 'official' || !nonEmpty(data.pcbUuid) || data.after !== roles.length ||
        actual.size !== expected.size || [...expected].some((designator) => !actual.has(designator))) {
        return evidenceMissing('SYNC 必须来自官方网表、绑定 PCB UUID 并包含全部实际位号');
      }
      return finish(current, pending, 'OUTLINE', 'SYNC', { pcbUuid: data.pcbUuid });
    }
    case 'OUTLINE': {
      if (!positiveSafe(data.layer11Count) ||
        typeof data.width !== 'number' || !Number.isFinite(data.width) || data.width <= 0 ||
        typeof data.height !== 'number' || !Number.isFinite(data.height) || data.height <= 0) {
        return evidenceMissing('OUTLINE 缺少正数板框尺寸或 layer11Count');
      }
      return finish(current, pending, 'LAYOUT');
    }
    case 'LAYOUT': {
      const expected = new Set(Object.values(current.placed).map((placement) => placement!.designator));
      const placed = Array.isArray(data.placed) ? data.placed : null;
      const actual = new Set(placed?.map((item) => record(item)?.des).filter(nonEmpty) ?? []);
      const coordinatesValid = placed?.every((item) => {
        const row = record(item);
        return typeof row?.x === 'number' && Number.isFinite(row.x) &&
          typeof row.y === 'number' && Number.isFinite(row.y);
      }) ?? false;
      if (data.engine !== 'cluster' || data.components !== roles.length ||
        placed?.length!==roles.length || actual.size !== expected.size || [...expected].some((designator) => !actual.has(designator)) ||
        !coordinatesValid) {
        return evidenceMissing('LAYOUT 必须由 cluster 引擎返回全部实际位号及有限坐标');
      }
      if (current.spec.regulatedMv && !closeCaps(placed!)) return evidenceMissing('C1/C2 到 U1 原点超过 5 mm 或缺失');
      return finish(current, pending, 'ROUTE');
    }
    case 'ROUTE': {
      if (data.engine !== 'official' || data.jobState !== 'completed' || routingState(data) !== 'complete') {
        return evidenceMissing('ROUTE 必须由官方引擎完成且明确读到 0 飞线');
      }
      if(current.spec.regulatedMv && !verifiedExits(data.padExits,current.nets.reduce((n,net)=>n+net.pins.length,0)))
        return evidenceMissing('焊盘出线检查不完整或仍有斜线，停止制造导出');
      return finish(current, pending, 'PCB_REVIEW');
    }
    case 'PCB_REVIEW': {
      if (pending.action.input.scope !== 'pcb' || !reviewedSuccessfully(data, 'pcb',roles.length)) {
        return evidenceMissing('PCB_REVIEW 未通过官方 DRC 与板框条件');
      }
      return finish(current, pending, 'FAB');
    }
    case 'FAB': {
      const bundle = currentFab([{ tool: 'eda_fab', ok: true, data }]);
      const content = record(data.pcbContent);
      if (!bundle || content?.components !== roles.length || content.hasOutline !== true) {
        return evidenceMissing('FAB 缺少当前三类文件元数据或 PCB 内容事实');
      }
      return finish(current, pending, 'VERIFY', 'FAB', { bundle });
    }
    case 'VERIFY': {
      if (!current.bundle || !validateVerifiedFiles(data.files, current.bundle)) {
        return evidenceMissing('VERIFY 文件与当前制造包不一致');
      }
      const next = structuredClone(current);
      next.pending = undefined;
      next.bundle = structuredClone(current.bundle);
      next.files = structuredClone(data.files) as VerifiedFile[];
      next.evidence.FAB = { ...current.evidence.FAB! };
      next.evidence.VERIFY = { seq: pending.seq, version: pending.version };
      next.version = current.version;
      next.stage = 'DONE';
      next.status = 'done';
      return validateFlow(next);
    }
  }
}
