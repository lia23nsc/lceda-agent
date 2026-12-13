import type { ProgressStep } from './progress.ts';

export type FabKind = 'gerber' | 'bom' | 'pickplace';

export type FabFileRef = {
  kind: FabKind;
  path: string;
  bytes: number;
};

export type FabBundle = {
  gate: { ok: true };
  files: FabFileRef[];
};

const REQUIRED_KINDS: FabKind[] = ['gerber', 'bom', 'pickplace'];

/**
 * 不改变设计、允许越过以寻找当前制造包的读取动作。
 * 失败也可能意味着目标工程或板子已不确定，因此审查和状态读取失败会阻断旧包。
 */
const READ_ONLY = new Set([
  'eda_inspect',
  'eda_review',
  'eda_check',
  'eda_snapshot',
  'eda_search',
  'eda_find_substitute',
  'eda_pcb_status',
  'eda_check_footprint',
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positiveBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function hasNegativeRead(step: ProgressStep): boolean {
  if (step.tool === 'eda_review') {
    if (!step.ok) return true;
    const data = record(step.data);
    const pcb = record(data?.pcb);
    const schematic = record(data?.schematic);
    const drc = record(pcb?.drc);
    const erc = record(schematic?.erc);
    return data?.verdict === 'fail' ||
      arrayLength(data?.mustFix) > 0 ||
      arrayLength(data?.blocked) > 0 ||
      positiveBytes(drc?.errors) ||
      positiveBytes(erc?.errors);
  }
  if (step.tool === 'eda_pcb_status') {
    if (!step.ok) return true;
    const data = record(step.data);
    return typeof data?.ratlines === 'number' &&
      Number.isSafeInteger(data.ratlines) &&
      data.ratlines > 0;
  }
  if (!step.ok && (step.tool === 'eda_check' || step.tool === 'eda_inspect')) return true;
  return false;
}

function packageFrom(data: unknown): FabBundle | null {
  const value = record(data);
  const gate = record(value?.gate);
  if (!value || value.unverified===true || gate?.ok !== true || !Array.isArray(value.files)) return null;

  const picked: FabFileRef[] = [];
  for (const kind of REQUIRED_KINDS) {
    const matches = value.files.filter((file) => record(file)?.kind === kind);
    if (matches.length !== 1) return null;
    const file = record(matches[0]);
    if (!file || typeof file.path !== 'string' || file.path.trim() === '' || !positiveBytes(file.bytes)) {
      return null;
    }
    picked.push({ kind, path: file.path, bytes: file.bytes });
  }

  if (new Set(picked.map((file) => file.path)).size !== picked.length) return null;
  return { gate: { ok: true }, files: picked };
}

/**
 * 只认证本次步骤链中最新、仍有效的制造包元数据。
 *
 * 从尾部逆序扫描，可以越过不改变设计的读取动作。最近一次导出失败立即返回 null，
 * 不回头采用更早的包；任何可能写入设计的动作也会让旧包失效。
 */
export function currentFab(steps: readonly ProgressStep[]): FabBundle | null {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index]!;
    if (step.tool === 'eda_fab') {
      return step.ok ? packageFrom(step.data) : null;
    }
    if (READ_ONLY.has(step.tool)) {
      if (hasNegativeRead(step)) return null;
      continue;
    }
    return null;
  }
  return null;
}
