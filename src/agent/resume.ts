/**
 * 跨会话的进度快照：把「上次跑到哪」落盘，下次开跑时能接着做。
 *
 * **为什么需要**：Agent 有步数上限，实测经常跑到一半被截断（两级电路 40 步、
 * 复杂板更久）。虽然现在中止时会打印进度摘要，但那只是**输出给用户看的文本**——
 * 下一次运行完全不知道上次做到哪，只能从头再来。
 *
 * 这里把 `summarizeProgress` 的结构化结果存进 `session.state.design.eda.lastRun`，
 * 下次运行时读出来注入上下文。
 *
 * **注入必须保守**：同一个工程目录下也可能要做一个**全新**的设计。
 * 所以注入时明确告知「这是上次中断时的进度，相关就接着做，无关就忽略」，
 * 并且允许调用方用 `resume:false` 关掉。
 */

import type { ProgressReport } from './progress.ts';

export type RunSnapshot = {
  /** 上次运行结束时的时间 */
  at: string;
  /** 那次运行的目标（用于判断和新任务是否相关） */
  goal: string;
  /** 进度 */
  report: ProgressReport;
  /** 怎么结束的：budget=超步数 / failed=连续失败 / llm=模型报错 / done=正常完成 */
  endedBy: 'budget' | 'failed' | 'llm' | 'done';
};

/** 从 session state 里读上次的快照 */
export function loadSnapshot(state: unknown): RunSnapshot | null {
  const eda = (state as { design?: { eda?: { lastRun?: unknown } } | null })?.design?.eda;
  const raw = eda?.lastRun;
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<RunSnapshot>;
  if (!s.report || typeof s.report !== 'object') return null;
  if (!s.at || !s.goal) return null;
  return {
    at: String(s.at),
    goal: String(s.goal),
    report: s.report as ProgressReport,
    endedBy: (s.endedBy as RunSnapshot['endedBy']) ?? 'budget',
  };
}

/** 把快照写回 session state（原地修改，调用方负责 save） */
export function saveSnapshot(state: unknown, snap: RunSnapshot): void {
  const s = state as { design?: Record<string, unknown> | null };
  if (!s) return;
  const design = (s.design as Record<string, unknown> | null) ?? {};
  const eda = (design.eda as Record<string, unknown> | undefined) ?? {};
  eda.lastRun = snap;
  s.design = { ...design, eda };
}

/**
 * 生成注入给模型的「上次进度」文本。
 *
 * 措辞要点：
 *  · 先说清楚这是**上次**的，不是当前任务
 *  · 给出判断依据（目标文本），让模型自己决定相关不相关
 *  · 明确「无关就忽略」，避免把新任务带偏
 */
export function renderResumeContext(snap: RunSnapshot): string {
  const r = snap.report;
  const lines: string[] = [];
  lines.push('## 上次运行留下的进度（仅供参考）');
  lines.push('');
  lines.push(`上次目标是：「${snap.goal}」`);
  lines.push(`结束方式：${describeEnd(snap.endedBy)}；结束时状态：${r.headline}`);
  if (r.done.length > 0) {
    lines.push('');
    lines.push('上次已完成：');
    for (const d of r.done) lines.push(`- ${d}`);
  }
  if (r.remaining.length > 0) {
    lines.push('');
    lines.push('上次还没做：');
    for (const x of r.remaining.slice(0, 6)) lines.push(`- ${x}`);
  }
  if (r.nextAction) {
    lines.push('');
    lines.push(`上次给出的下一步建议：${r.nextAction}`);
  }
  lines.push('');
  lines.push(
    '**如果当前任务和上面的目标相关**：先用 eda_inspect({full:true}) 核对现状' +
      '（工程可能被手工改过，不要盲信上面的进度），确认后再接着做，不要从头重来。',
  );
  lines.push('**如果是全新任务**：忽略上面全部内容，按当前目标重新开始。');
  return lines.join('\n');
}

function describeEnd(k: RunSnapshot['endedBy']): string {
  switch (k) {
    case 'budget':
      return '步数用尽被截断';
    case 'failed':
      return '连续失败中止';
    case 'llm':
      return '模型调用出错';
    case 'done':
      return '正常完成';
  }
}