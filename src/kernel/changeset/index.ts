/**
 * 增量改版：让"改一个器件"真正只改一处。
 *
 * 关键机制是**语义派生 id**（`src/lib/eprj3/ids.ts`）：
 * 同一个器件在每次编译时得到同一个 id，所以"没变的图元"其 (docType,type,id)
 * 与内容哈希都不会变——这让"未受影响区域零 diff"成为**可机器判定**的事实，
 * 而不是凭感觉说"我只改了一点"。
 *
 * 流程：
 *   plan   —— 记录变更意图 + 变更前的图元指纹快照 + 是否触碰 hard lock
 *   apply  —— 重跑生成，对比前后指纹，输出 unchanged/changed/added/removed
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRecords } from '../../lib/eprj3/record.ts';

export type AtomFingerprint = Record<string, string>; // "docType|type|id" -> sha1(payload)

export type ChangePlan = {
  id: string;
  createdAt: string;
  request: string;
  /** 目标器件清单（C 码）；为空表示"仅重新生成" */
  parts: string[];
  /** 变更前触碰到的 hard 锁定约束（应为空，非空即拒绝） */
  locksTouched: string[];
  baselineRev: number;
  baseline: AtomFingerprint;
};

export type ApplyResult = {
  planId: string;
  rev: number;
  unchanged: number;
  changed: number;
  added: number;
  removed: number;
  /** 变化的图元键（最多列出 20 个） */
  changedKeys: string[];
  /** 未受影响区域是否零变化 */
  zeroDiffOnUntouched: boolean;
};

/** 计算一份 eprj3 文本的图元指纹 */
export function fingerprint(text: string): AtomFingerprint {
  const out: AtomFingerprint = {};
  let docUuid = '';
  let docType = '';
  for (const rec of parseRecords(text)) {
    if (rec.head.type === 'DOCHEAD') {
      const h = rec.payload as { docType?: string; uuid?: string };
      docType = String(h.docType ?? '');
      docUuid = String(h.uuid ?? '');
      continue;
    }
    if (rec.payload === '') continue;
    // key 必须带文档 uuid：单例图元（META/CANVAS）在每个文档里 id 都是 "META"/"CANVAS"，
    // 不带 uuid 会让不同文档的单例撞到同一个键，把"没变"误判成"变了"。
    const key = `${docUuid}|${docType}|${rec.head.type}|${rec.head.id ?? '(singleton)'}`;
    out[key] = createHash('sha1').update(JSON.stringify(rec.payload)).digest('hex').slice(0, 12);
  }
  return out;
}

export function compareFingerprints(
  before: AtomFingerprint,
  after: AtomFingerprint,
): { unchanged: string[]; changed: string[]; added: string[]; removed: string[] } {
  const unchanged: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];

  for (const [k, v] of Object.entries(after)) {
    if (!(k in before)) added.push(k);
    else if (before[k] !== v) changed.push(k);
    else unchanged.push(k);
  }
  for (const k of Object.keys(before)) {
    if (!(k in after)) removed.push(k);
  }
  return { unchanged, changed, added, removed };
}

const PLANS_DIR = '.wish/changes';

export function planPath(projectDir: string, id: string): string {
  return join(projectDir, PLANS_DIR, `${id}.json`);
}

export function savePlan(projectDir: string, plan: ChangePlan): void {
  const p = planPath(projectDir, plan.id);
  mkdirSync(join(projectDir, PLANS_DIR), { recursive: true });
  writeFileSync(p, JSON.stringify(plan, null, 2), 'utf-8');
}

export function loadPlan(projectDir: string, id: string): ChangePlan | null {
  const p = planPath(projectDir, id);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as ChangePlan;
  } catch {
    return null;
  }
}

export function listPlans(projectDir: string): string[] {
  const dir = join(projectDir, PLANS_DIR);
  if (!existsSync(dir)) return [];
  return readFileSync(dir, 'utf-8') ? [] : [];
}
