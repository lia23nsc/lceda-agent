import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifyFabFiles } from './delivery.ts';
import { Session } from './session.ts';
import { invoke } from '../lceda/cli.ts';
import { attachFlow, readFlow, settle, type FlowState, type Receipt } from './workflow-state.ts';
import type { SessionHandle } from './types.ts';

function digest(value:unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Persist the successful tool result and post-tool EDA state in one atomic session save.
export function journalReceipt(session:SessionHandle, flow:FlowState, receipt:Receipt) {
  const design = attachFlow(session.state.design,flow);
  design.receipt = {receipt, checksum:digest([flow,design.eda,receipt])};
  session.state.design = design;
  session.save();
  delete design.receipt;
}

async function activeProject(id:string) {
  const result = await invoke<string>(id,
    'const p = await eda.dmt_Project.getCurrentProjectInfo(); return p?.uuid || p?.projectUuid;');
  if (!result.ok) throw Error('EDA_PROJECT_UNAVAILABLE');
  return result.value;
}

// One directed settlement only. No registry, editor writes or implicit continuation.
export async function reconcile(dir:string, active=activeProject, expected?:FlowState) {
  const session = Session.open(dir);
  const original = digest(session.state);
  const read = readFlow(session.state.design);
  if (!read.ok || !read.value?.pending || read.value.status!=='running' || read.value.fault ||
      session.state.projectDir!==resolve(dir) || session.state.locks.some(l=>l.strength==='hard'))
    throw Error('WORKFLOW_RECONCILE_REQUIRED');
  const flow = read.value;
  if (expected && !isDeepStrictEqual(expected,flow)) throw Error('WORKFLOW_STATE_CHANGED');
  const design = session.state.design as {receipt?:{receipt:Receipt;checksum:string};eda?:FlowState['project']};
  const journal = design.receipt;
  if (!journal?.receipt?.result.ok || flow.nextSeq>flow.maxSteps || flow.pending!.version!==flow.version ||
      journal.checksum!==digest([flow,design.eda,journal.receipt])) throw Error('WORKFLOW_RECEIPT_MISMATCH');
  const next = settle(flow,journal.receipt);
  if (!next.ok) throw Error(next.error.code);
  const project = next.value.project;
  if (!project || !design.eda || project.projectId!==design.eda.projectId ||
      project.sessionId!==design.eda.sessionId || project.pageUuid!==design.eda.pageUuid ||
      project.schematicUuid!==design.eda.schematicUuid || await active(project.sessionId)!==project.projectId)
    throw Error('EDA_PROJECT_MISMATCH');
  if (next.value.bundle) {
    const files = await verifyFabFiles(dir,next.value.bundle);
    if (!files.ok || (next.value.files && !isDeepStrictEqual(next.value.files,files.value)))
      throw Error('FAB_FILES_INVALID');
  }
  if (original!==digest(Session.open(dir).state)) throw Error('WORKFLOW_STATE_CHANGED');
  delete design.receipt;
  session.state.design = attachFlow(design,next.value);
  session.save();
  return next.value;
}
