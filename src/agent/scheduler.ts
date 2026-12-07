/**
 * 内置调度器：让 agent 自己按时做事，不依赖任何宿主（DSH / cron / Windows 任务计划）。
 *
 * 为什么要放进内核：
 *  · 这个 Agent 的定位是"独立"——它的定时能力不该由外部平台提供；
 *  · 同一个能力要在 CLI、MCP、未来的 wishd 里都能用，必须在内核层实现；
 *  · 任务状态要跟着工程走（.wish/schedule.json），换机器也能续上。
 *
 * 形态：
 *  · `wish daemon`           前台常驻，按 tick 检查到期任务
 *  · `wish daemon --once`    跑一轮到期任务后退出（适合被其它调度器调用）
 *  · `wish schedule add/rm/list`  管理任务
 *
 * 三条工程约束：
 *  1. 单实例：用 .wish/scheduler.pid 防重复启动；
 *  2. 有状态：lastRunAt 落盘，重启不会把"刚跑过"的任务重跑一遍；
 *  3. 失败不致命：单个任务异常只记日志，调度循环继续。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadWatchlist, refreshPrices, type RefreshResult } from '../lib/partlib/refresh.ts';

export type TaskKind = 'price-refresh' | 'snapshot-gc';

export type ScheduledTask = {
  id: string;
  kind: TaskKind;
  /** 间隔（毫秒） */
  intervalMs: number;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: 'ok' | 'fail' | 'partial';
  lastSummary?: string;
  nextRunAt?: string;
  config?: {
    /** price-refresh：要刷新的料号；不填则读 watchlist */
    codes?: string[];
    /** price-refresh：watchlist 相对工程根的路径 */
    watchlist?: string;
  };
};

export type TaskRunResult = {
  id: string;
  kind: TaskKind;
  at: string;
  status: 'ok' | 'fail' | 'partial';
  summary: string;
  detail?: unknown;
};

type SchedulerFile = { version: 1; tasks: ScheduledTask[] };

const FILE = '.wish/schedule.json';
const PID = '.wish/scheduler.pid';
const LOG = '.wish/logs/scheduler.log';

export function parseInterval(input: string): number {
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(input.trim());
  if (!m) throw new Error(`无法解析间隔：${input}（示例：30s / 30m / 2h）`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 'm').toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  if (n <= 0) throw new Error('间隔必须大于 0');
  return n * mult;
}

export function formatInterval(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

export class Scheduler {
  readonly projectDir: string;
  private file: string;
  private state: SchedulerFile;
  private timer: NodeJS.Timeout | null = null;

  constructor(projectDir: string) {
    this.projectDir = projectDir;
    this.file = join(projectDir, FILE);
    this.state = this.load();
  }

  private load(): SchedulerFile {
    if (!existsSync(this.file)) return { version: 1, tasks: [] };
    try {
      return JSON.parse(readFileSync(this.file, 'utf-8')) as SchedulerFile;
    } catch {
      return { version: 1, tasks: [] };
    }
  }

  save(): void {
    mkdirSync(join(this.projectDir, '.wish'), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf-8');
  }

  list(): ScheduledTask[] {
    return [...this.state.tasks].sort((a, b) => a.id.localeCompare(b.id));
  }

  add(task: { kind: TaskKind; intervalMs: number; config?: ScheduledTask['config']; id?: string }): ScheduledTask {
    if (task.intervalMs <= 0) throw new Error('间隔必须大于 0');
    const id = task.id ?? `${task.kind}-${formatInterval(task.intervalMs)}`;
    if (this.state.tasks.some((t) => t.id === id)) throw new Error(`任务 id 已存在：${id}`);
    const t: ScheduledTask = {
      id,
      kind: task.kind,
      intervalMs: task.intervalMs,
      enabled: true,
      ...(task.config ? { config: task.config } : {}),
      nextRunAt: new Date().toISOString(),
    };
    this.state.tasks.push(t);
    this.save();
    return t;
  }

  remove(id: string): boolean {
    const before = this.state.tasks.length;
    this.state.tasks = this.state.tasks.filter((t) => t.id !== id);
    if (this.state.tasks.length !== before) this.save();
    return this.state.tasks.length !== before;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const t = this.state.tasks.find((x) => x.id === id);
    if (!t) return false;
    t.enabled = enabled;
    this.save();
    return true;
  }

  /** 到期任务（enabled 且 nextRunAt ≤ now） */
  due(now = new Date()): ScheduledTask[] {
    return this.state.tasks.filter((t) => {
      if (!t.enabled) return false;
      if (!t.lastRunAt) return true; // 从未跑过：立即执行一次
      const next = new Date(t.nextRunAt ?? new Date(new Date(t.lastRunAt).getTime() + t.intervalMs).toISOString());
      return next.getTime() <= now.getTime();
    });
  }

  private log(line: string): void {
    const dir = join(this.projectDir, '.wish', 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(this.projectDir, LOG), `${new Date().toISOString()} ${line}\n`, 'utf-8');
  }

  /** 执行一个任务 */
  async runTask(task: ScheduledTask): Promise<TaskRunResult> {
    const at = new Date().toISOString();
    try {
      const detail = await this.execute(task);
      const result = detail as { status: TaskRunResult['status']; summary: string; raw?: unknown };
      task.lastRunAt = at;
      task.lastStatus = result.status;
      task.lastSummary = result.summary;
      task.nextRunAt = new Date(Date.now() + task.intervalMs).toISOString();
      this.save();
      this.log(`[${task.id}] ${result.status} ${result.summary}`);
      return { id: task.id, kind: task.kind, at, status: result.status, summary: result.summary, detail: result.raw };
    } catch (err) {
      const msg = (err as Error).message;
      task.lastRunAt = at;
      task.lastStatus = 'fail';
      task.lastSummary = msg;
      task.nextRunAt = new Date(Date.now() + task.intervalMs).toISOString();
      this.save();
      this.log(`[${task.id}] fail ${msg}`);
      return { id: task.id, kind: task.kind, at, status: 'fail', summary: msg };
    }
  }

  private async execute(task: ScheduledTask): Promise<{ status: TaskRunResult['status']; summary: string; raw?: unknown }> {
    switch (task.kind) {
      case 'price-refresh': {
        const codes =
          task.config?.codes && task.config.codes.length > 0
            ? task.config.codes
            : loadWatchlist(join(this.projectDir, task.config?.watchlist ?? 'prices/watchlist.json'));
        if (codes.length === 0) {
          return { status: 'fail', summary: '没有可刷新的料号（watchlist 为空）' };
        }
        const r: RefreshResult = await refreshPrices({
          codes,
          outputDir: join(this.projectDir, 'prices'),
        });
        const status = r.failed.length === 0 ? 'ok' : r.ok === 0 ? 'fail' : 'partial';
        return {
          status,
          summary: `刷新 ${r.requested} 个料号，成功 ${r.ok}，失败 ${r.failed.length}，变化 ${r.changes.length} 处`,
          raw: { changes: r.changes, failed: r.failed },
        };
      }
      case 'snapshot-gc': {
        const { SnapshotStore } = await import('./snapshot.ts');
        const store = new SnapshotStore(this.projectDir);
        const keep = 20;
        const r = store.gc(keep);
        return { status: 'ok', summary: `清理快照：删除 ${r.removedSnapshots} 个版本、${r.removedObjects} 个对象`, raw: r };
      }
      default:
        throw new Error(`未知任务类型：${(task as ScheduledTask).kind}`);
    }
  }

  /** 运行所有到期任务 */
  async runDue(now = new Date()): Promise<TaskRunResult[]> {
    const due = this.due(now);
    const out: TaskRunResult[] = [];
    for (const t of due) out.push(await this.runTask(t));
    return out;
  }

  /**
   * 常驻循环。foreground=true 时阻塞当前进程。
   * tick 默认 30s——比最小任务间隔小一个数量级即可，避免空转耗电。
   */
  start(opts: { tickMs?: number; onResult?: (r: TaskRunResult) => void } = {}): void {
    const tickMs = opts.tickMs ?? 30_000;
    const pidFile = join(this.projectDir, PID);

    if (existsSync(pidFile)) {
      const old = Number(readFileSync(pidFile, 'utf-8').trim());
      if (Number.isInteger(old) && old > 0 && old !== process.pid) {
        let alive = false;
        try {
          process.kill(old, 0);
          alive = true;
        } catch {
          alive = false;
        }
        if (alive) {
          throw new Error(`调度器已在运行（pid ${old}）。如确认已停止，删除 ${PID} 后重试。`);
        }
      }
    }
    mkdirSync(join(this.projectDir, '.wish'), { recursive: true });
    writeFileSync(pidFile, String(process.pid), 'utf-8');

    const cleanup = (): void => {
      try {
        rmSync(pidFile);
      } catch {
        /* ignore */
      }
    };
    process.on('SIGINT', () => {
      cleanup();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      cleanup();
      process.exit(0);
    });
    process.on('exit', cleanup);

    const tick = async (): Promise<void> => {
      try {
        const results = await this.runDue();
        for (const r of results) opts.onResult?.(r);
      } catch (err) {
        this.log(`tick 异常：${(err as Error).message}`);
      }
    };

    void tick();
    this.timer = setInterval(() => void tick(), tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      rmSync(join(this.projectDir, PID));
    } catch {
      /* ignore */
    }
  }

  /** 下一个待执行任务的时间 */
  nextRun(): { id: string; at: string } | null {
    const enabled = this.state.tasks.filter((t) => t.enabled);
    if (enabled.length === 0) return null;
    const withNext = enabled.map((t) => ({
      id: t.id,
      at: t.nextRunAt ?? new Date().toISOString(),
    }));
    withNext.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    return withNext[0]!;
  }
}
