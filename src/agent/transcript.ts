/**
 * 运行历史（transcript）：把 agent 每一步的决策链落盘成 JSONL。
 *
 * 为什么需要：
 *  · 没有它，agent 跑完就只剩控制台输出和产物，**模型的决策链全部丢失**；
 *  · 出了问题无法回答"模型当时为什么选这个器件"；
 *  · 断点续跑需要知道"之前做到哪一步"；
 *  · 交接审计需要完整轨迹（谁在什么时候调了什么、结果如何）。
 *
 * 格式：每行一个 JSON 对象，四种事件：
 *  {"ev":"run.start","ts":...,"goal":"...","model":"..."}
 *  {"ev":"step","i":0,"tool":"eda_search","input":{...},"ok":true,"ms":812,"result":{...截断}}
 *  {"ev":"note","ts":...,"text":"..."}          // 中间说明
 *  {"ev":"run.end","ts":...,"ok":true,"summary":"...","steps":N}
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export type RunStartEvent = {
  ev: 'run.start';
  ts: string;
  goal: string;
  model: string;
  /** 项目目录（便于跨文件定位） */
  dir: string;
};

export type StepEvent = {
  ev: 'step';
  i: number;
  ts: string;
  tool: string;
  input: unknown;
  ok: boolean;
  ms: number;
  /** 工具返回（截断到上限，防止一条日志吞掉磁盘） */
  result: unknown;
};

export type NoteEvent = { ev: 'note'; ts: string; text: string };

export type RunEndEvent = {
  ev: 'run.end';
  ts: string;
  ok: boolean;
  summary: string;
  steps: number;
  failedAt?: string;
};

export type TranscriptEvent = RunStartEvent | StepEvent | NoteEvent | RunEndEvent;

/** 单条 result 的最大字节数（超过截断并标注） */
const MAX_RESULT_BYTES = 4000;

function truncateResult(result: unknown): unknown {
  const text = JSON.stringify(result);
  if (text === undefined || text.length <= MAX_RESULT_BYTES) return result;
  return { __truncated: true, head: text.slice(0, MAX_RESULT_BYTES), totalBytes: text.length };
}

export class TranscriptStore {
  private readonly filePath: string;
  private stepCount = 0;

  constructor(dir: string, id?: string) {
    const tDir = join(dir, 'transcripts');
    if (!existsSync(tDir)) mkdirSync(tDir, { recursive: true });
    const stamp = id ?? new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    this.filePath = join(tDir, `${stamp}.jsonl`);
  }

  static resume(dir:string, goal:string, model:string, prefix:readonly string[]) {
    const logs = TranscriptStore.list(dir);
    if (logs.length !== 1) throw Error('Expected one interrupted transcript');
    const file = logs[0]!.file;
    const {events,badLines} = TranscriptStore.load(file);
    const start = events[0];
    if (badLines || start?.ev !== 'run.start' || start.dir !== dir || start.goal !== goal ||
        start.model !== model || events.length !== prefix.length + 1 ||
        prefix.some((tool,i)=>{
          const event = events[i+1];
          return event?.ev !== 'step' || !event.ok || event.i !== i || event.tool !== tool;
        })) throw Error('Interrupted transcript mismatch');
    const store = new TranscriptStore(dir,basename(file,'.jsonl'));
    store.stepCount = prefix.length;
    return store;
  }

  get path(): string {
    return this.filePath;
  }

  private append(ev: TranscriptEvent): void {
    appendFileSync(this.filePath, JSON.stringify(ev) + '\n', 'utf-8');
  }

  start(goal: string, model: string, dir: string): void {
    this.append({ ev: 'run.start', ts: new Date().toISOString(), goal, model, dir });
  }

  step(i: number, tool: string, input: unknown, ok: boolean, ms: number, result: unknown): void {
    this.stepCount++;
    this.append({
      ev: 'step',
      i,
      ts: new Date().toISOString(),
      tool,
      input,
      ok,
      ms,
      result: truncateResult(result),
    });
  }

  note(text: string): void {
    this.append({ ev: 'note', ts: new Date().toISOString(), text });
  }

  end(ok: boolean, summary: string, failedAt?: string): void {
    this.append({
      ev: 'run.end',
      ts: new Date().toISOString(),
      ok,
      summary,
      steps: this.stepCount,
      ...(failedAt ? { failedAt } : {}),
    });
  }

  /** 读取一份 transcript（按行解析，坏行跳过并计数） */
  static load(file: string): { events: TranscriptEvent[]; badLines: number } {
    if (!existsSync(file)) return { events: [], badLines: 0 };
    const events: TranscriptEvent[] = [];
    let badLines = 0;
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as TranscriptEvent);
      } catch {
        badLines++;
      }
    }
    return { events, badLines };
  }

  /** 列出一个工程目录下所有 transcript（按时间序） */
  static list(dir: string): Array<{ file: string; startedAt?: string; goal?: string; steps: number; ok?: boolean }> {
    const tDir = join(dir, 'transcripts');
    if (!existsSync(tDir)) return [];
    const out: Array<{ file: string; startedAt?: string; goal?: string; steps: number; ok?: boolean }> = [];
    for (const f of readdirSync(tDir).filter((x) => x.endsWith('.jsonl')).sort()) {
      const { events } = TranscriptStore.load(join(tDir, f));
      const start = events.find((e) => e.ev === 'run.start') as RunStartEvent | undefined;
      const end = events.findLast((e) => e.ev === 'run.end') as RunEndEvent | undefined;
      out.push({
        file: join(tDir, f),
        ...(start ? { startedAt: start.ts, goal: start.goal } : {}),
        steps: events.filter((e) => e.ev === 'step').length,
        ...(end ? { ok: end.ok } : {}),
      });
    }
    return out;
  }

  /**
   * 生成"续跑上下文"：把最近一次运行压缩成一段给模型看的文本。
   * 只保留：目标、每步的工具与成败、结束状态。输入输出细节不进（太长）。
   */
  static summarizeForResume(file: string): string | null {
    const { events } = TranscriptStore.load(file);
    if (events.length === 0) return null;
    const start = events.find((e) => e.ev === 'run.start') as RunStartEvent | undefined;
    const end = events.findLast((e) => e.ev === 'run.end') as RunEndEvent | undefined;
    const steps = events.filter((e): e is StepEvent => e.ev === 'step');
    if (!start) return null;

    const lines: string[] = [];
    lines.push(`上次目标：${start.goal}`);
    if (end) {
      const stateText = end.ok ? '成功' : '失败（' + (end.failedAt ?? '?') + '）';
      lines.push(`上次结果：${stateText}，共 ${end.steps} 步`);
    } else {
      lines.push('上次运行未正常结束（可能被中断）');
    }
    if (steps.length > 0) {
      lines.push('已执行步骤：');
      for (const s of steps) {
        const icon = s.ok ? '✔' : '✘';
        lines.push(`  ${icon} [${s.i}] ${s.tool} (${s.ms}ms)`);
      }
      const lastOk = [...steps].reverse().find((s) => s.ok);
      if (lastOk) {
        lines.push(`最后成功的步骤是 ${lastOk.tool}（第 ${lastOk.i} 步）。从这之后继续。`);
      }
    }
    return lines.join('\n');
  }
}
