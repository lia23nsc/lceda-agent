import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scheduler, parseInterval, formatInterval } from '../src/agent/scheduler.ts';
import { SnapshotStore } from '../src/agent/snapshot.ts';

function tmpProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wish-sched-'));
  writeFileSync(join(dir, 'spec.json'), '{}', 'utf-8');
  return dir;
}

test('间隔解析：s / m / h 与纯数字', () => {
  assert.equal(parseInterval('30m'), 1_800_000);
  assert.equal(parseInterval('90s'), 90_000);
  assert.equal(parseInterval('2h'), 7_200_000);
  assert.equal(parseInterval('15'), 900_000); // 默认按分钟
  assert.throws(() => parseInterval('abc'), /无法解析间隔/);
  assert.throws(() => parseInterval('0m'), /必须大于 0/);
});

test('间隔格式化可读', () => {
  assert.equal(formatInterval(1_800_000), '30m');
  assert.equal(formatInterval(7_200_000), '2h');
  assert.equal(formatInterval(90_000), '90s');
});

test('任务增删改查与持久化', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  const t = s.add({ kind: 'price-refresh', intervalMs: 1_800_000 });
  assert.equal(t.id, 'price-refresh-30m');
  assert.equal(t.enabled, true);

  // 持久化：换一个实例能读到
  const s2 = new Scheduler(dir);
  assert.equal(s2.list().length, 1);
  assert.equal(s2.list()[0]!.kind, 'price-refresh');

  assert.equal(s2.setEnabled(t.id, false), true);
  assert.equal(new Scheduler(dir).list()[0]!.enabled, false);

  assert.equal(s2.remove(t.id), true);
  assert.equal(new Scheduler(dir).list().length, 0);
  assert.equal(s2.remove('nope'), false);
  rmSync(dir, { recursive: true, force: true });
});

test('重复 id 会被拒绝', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'price-refresh', intervalMs: 1_800_000 });
  assert.throws(() => s.add({ kind: 'price-refresh', intervalMs: 1_800_000 }), /已存在/);
  rmSync(dir, { recursive: true, force: true });
});

test('到期判定：从未执行过的任务立即到期', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'price-refresh', intervalMs: 1_800_000 });
  assert.equal(s.due().length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('到期判定：执行后在间隔内不再到期', async () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 1_800_000 });

  // snapshot-gc 不需要网络，可安全实跑
  const r = await s.runTask(s.list()[0]!);
  assert.equal(r.status, 'ok');
  assert.equal(s.due().length, 0, '刚跑过不应再次到期');

  // 时间推进 31 分钟后应再次到期
  const later = new Date(Date.now() + 31 * 60_000);
  assert.equal(s.due(later).length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('任务执行结果落盘，重启后可读', async () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 60_000 });
  await s.runTask(s.list()[0]!);

  const raw = JSON.parse(readFileSync(join(dir, '.wish', 'schedule.json'), 'utf-8')) as {
    tasks: Array<{ lastStatus: string; lastSummary: string; nextRunAt: string }>;
  };
  assert.equal(raw.tasks[0]!.lastStatus, 'ok');
  assert.ok(raw.tasks[0]!.lastSummary.includes('清理快照'));
  assert.ok(raw.tasks[0]!.nextRunAt);
  rmSync(dir, { recursive: true, force: true });
});

test('未知任务类型：返回 fail 而不是抛出导致调度循环崩溃', async () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 60_000 });
  const t = s.list()[0]!;
  (t as { kind: string }).kind = 'unknown-kind';
  const r = await s.runTask(t);
  assert.equal(r.status, 'fail');
  assert.match(r.summary, /未知任务类型/);
  rmSync(dir, { recursive: true, force: true });
});

test('nextRun 返回最早到期的任务', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ id: 'a', kind: 'snapshot-gc', intervalMs: 3_600_000 });
  s.add({ id: 'b', kind: 'snapshot-gc', intervalMs: 60_000 });
  const next = s.nextRun();
  assert.ok(next);
  assert.ok(['a', 'b'].includes(next!.id));
  rmSync(dir, { recursive: true, force: true });
});

test('snapshot-gc 真的会回收旧快照', async () => {
  const dir = tmpProject();
  const store = new SnapshotStore(dir);
  for (let i = 1; i <= 25; i++) {
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: i }), 'utf-8');
    store.commit(`v${i}`);
  }
  assert.equal(store.list().length, 25);

  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 60_000 });
  const r = await s.runTask(s.list()[0]!);
  assert.equal(r.status, 'ok');
  assert.equal(new SnapshotStore(dir).list().length, 20);
  rmSync(dir, { recursive: true, force: true });
});

test('单实例锁：pid 文件指向存活的其它进程时拒绝启动', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 60_000 });

  // 用父进程 pid 模拟"另一个仍在运行的调度器"（必然存活且不等于自己）
  writeFileSync(join(dir, '.wish', 'scheduler.pid'), String(process.ppid), 'utf-8');
  assert.throws(() => s.start({ tickMs: 60_000 }), /已在运行/);
  s.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('单实例锁：陈旧 pid（进程已不存在）允许启动并覆盖', () => {
  const dir = tmpProject();
  const s = new Scheduler(dir);
  s.add({ kind: 'snapshot-gc', intervalMs: 60_000 });

  writeFileSync(join(dir, '.wish', 'scheduler.pid'), '999999', 'utf-8');
  assert.doesNotThrow(() => s.start({ tickMs: 3_600_000 }));
  assert.equal(readFileSync(join(dir, '.wish', 'scheduler.pid'), 'utf-8').trim(), String(process.pid));
  s.stop();
  rmSync(dir, { recursive: true, force: true });
});
