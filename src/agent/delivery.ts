import type { ProgressStep } from './progress.ts';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Check, VerifiedFile } from './workflow-state.ts';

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

function invalid(message: string): Check<never> {
  return {
    ok: false,
    error: { code: 'FAB_FILES_INVALID', message },
  };
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel);
}

/**
 * Verify the three files named by a current manufacturer bundle.
 *
 * This is deliberately an independently discoverable file check, not a
 * conversion of the transcript into expected hashes. A first run establishes
 * the references and a later run recomputes them from disk.
 */
export async function verifyFabFiles(
  dir: string,
  bundle: FabBundle,
): Promise<Check<VerifiedFile[]>> {
  if (!bundle || bundle.gate?.ok !== true || !Array.isArray(bundle.files)) {
    return invalid('制造包缺少通过闸门的 gate 或文件清单');
  }
  if (bundle.files.length !== REQUIRED_KINDS.length) {
    return invalid(`制造包必须恰好包含 ${REQUIRED_KINDS.length} 个文件`);
  }

  const root = resolve(dir);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    if (!statSync(realRoot).isDirectory()) return invalid(`工程根目录不是目录：${root}`);
  } catch (error) {
    return invalid(`无法读取工程根目录：${(error as Error).message}`);
  }
  const fabRoot = resolve(root, 'build', 'fab');
  let realFabRoot: string;
  try {
    realFabRoot = realpathSync(fabRoot);
    if (!statSync(realFabRoot).isDirectory()) return invalid(`制造目录不是目录：${fabRoot}`);
  } catch (error) {
    return invalid(`无法读取本轮 build/fab：${(error as Error).message}`);
  }
  if (!insideRoot(realRoot, realFabRoot)) {
    return invalid('本轮 build/fab 解析后越出工程目录');
  }

  const kinds = new Set<FabKind>();
  const paths = new Set<string>();
  const realPaths = new Set<string>();
  const verified: VerifiedFile[] = [];

  for (const file of bundle.files) {
    if (!file || !REQUIRED_KINDS.includes(file.kind)) {
      return invalid(`制造包包含未知文件类型：${String(file?.kind)}`);
    }
    if (kinds.has(file.kind)) return invalid(`制造包重复包含 ${file.kind}`);
    kinds.add(file.kind);

    if (typeof file.path !== 'string' || file.path.trim() === '') {
      return invalid(`${file.kind} 缺少非空路径`);
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes <= 0) {
      return invalid(`${file.kind} 的字节数必须是正安全整数`);
    }
    if (paths.has(file.path)) return invalid(`制造包重复引用同一路径：${file.path}`);
    paths.add(file.path);

    const candidate = isAbsolute(file.path) ? resolve(file.path) : resolve(root, file.path);
    if (!insideRoot(root, candidate)) {
      return invalid(`${file.kind} 路径越出本轮工程：${file.path}`);
    }
    if (!insideRoot(fabRoot, candidate)) {
      return invalid(`${file.kind} 必须位于本轮 build/fab：${file.path}`);
    }

    let entry;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      return invalid(`${file.kind} 文件不存在或不可读：${(error as Error).message}`);
    }
    if (entry.isSymbolicLink()) return invalid(`${file.kind} 不允许使用符号链接冒充文件`);
    if (!entry.isFile()) return invalid(`${file.kind} 必须是常规文件，不能是目录或特殊文件`);

    let realFile: string;
    try {
      realFile = realpathSync(candidate);
    } catch (error) {
      return invalid(`${file.kind} 真实路径不可读：${(error as Error).message}`);
    }
    if (!insideRoot(realRoot, realFile)) {
      return invalid(`${file.kind} 解析后的路径越出本轮工程：${file.path}`);
    }
    if (!insideRoot(realFabRoot, realFile)) {
      return invalid(`${file.kind} 解析后的路径越出本轮 build/fab：${file.path}`);
    }
    if (realPaths.has(realFile)) return invalid(`制造包的不同类型不能指向同一真实文件：${file.path}`);
    realPaths.add(realFile);

    let actualBytes: number;
    let bytes: Buffer;
    try {
      const stat = statSync(realFile);
      if (!stat.isFile()) return invalid(`${file.kind} 必须是常规文件：${file.path}`);
      actualBytes = stat.size;
      bytes = readFileSync(realFile);
    } catch (error) {
      return invalid(`${file.kind} 无法读取内容：${(error as Error).message}`);
    }
    if (actualBytes !== file.bytes) {
      return invalid(`${file.kind} 字节数不符：回执 ${file.bytes}，磁盘 ${actualBytes}`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    verified.push({ kind: file.kind, path: file.path, bytes: actualBytes, sha256 });
  }

  if (!REQUIRED_KINDS.every((kind) => kinds.has(kind))) {
    return invalid('制造包缺少 Gerber、BOM 或贴片坐标');
  }
  return { ok: true, value: verified };
}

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
