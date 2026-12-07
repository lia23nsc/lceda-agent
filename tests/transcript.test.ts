import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptStore } from '../src/agent/transcript.ts';

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'wish-transcript-'));
}

test('transcript：完整一次运行的事件序列', () => {
  const dir = tmpDir();
  try {
    const t = new TranscriptStore(dir, 'fixed-id');
    t.start('做一个 LDO 电路', 'qwen-plus', dir);
    t.step(0, 'eda_project', { fresh: true }, true, 120, { ok: true, data: { pageName: 'P1' } });
    t.step(1, 'eda_place', { lcsc: 'C5446' }, false, 60, { code: 'DEVICE_NOT_IN_LIBRARY' });
    t.note('模型换了一个器件');
    t.end(false, '失败：器件不存在', 'eda_place');

    const { events, badLines } = TranscriptStore.load(t.path);
    assert.equal(badLines, 0);
    assert.equal(events.length, 5);
    assert.equal(events[0]!.ev, 'run.start');
    assert.equal((events[1] as { tool: string }).tool, 'eda_project');
    assert.equal(events[4]!.ev, 'run.end');
    assert.equal((events[4] as { steps: number }).steps, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript：超大 result 被截断且带标注', () => {
  const dir = tmpDir();
  try {
    const t = new TranscriptStore(dir, 'big');
    const huge = { data: 'x'.repeat(20_000) };
    t.start('g', 'm', dir);
    t.step(0, 'eda_snapshot', {}, true, 10, huge);

    const { events } = TranscriptStore.load(t.path);
    const step = events[1] as { result: { __truncated?: boolean; totalBytes?: number } };
    assert.equal(step.result.__truncated, true, '应被截断');
    assert.ok((step.result.totalBytes ?? 0) > 20000, '应记录原始大小');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript：坏行跳过不崩', () => {
  const dir = tmpDir();
  try {
    const f = join(dir, 'transcripts', 'bad.jsonl');
    mkdirSync(join(dir, 'transcripts'), { recursive: true });
    writeFileSync(f, '{"ev":"run.start","ts":"1","goal":"g","model":"m","dir":"d"}\n{broken line\n', 'utf-8');
    const { events, badLines } = TranscriptStore.load(f);
    assert.equal(events.length, 1);
    assert.equal(badLines, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript：list 按时间排序并给出概要', () => {
  const dir = tmpDir();
  try {
    const a = new TranscriptStore(dir, 'aaa');
    a.start('第一次', 'm', dir);
    a.step(0, 'eda_project', {}, true, 10, {});
    a.end(true, '成功', undefined);

    const b = new TranscriptStore(dir, 'bbb');
    b.start('第二次', 'm', dir);
    b.end(false, '失败', 'eda_wiring');

    const list = TranscriptStore.list(dir);
    assert.equal(list.length, 2);
    assert.equal(list[0]!.steps, 1);
    assert.equal(list[0]!.ok, true);
    assert.equal(list[1]!.ok, false);
    assert.equal(list[1]!.goal, '第二次');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript：summarizeForResume 输出可注入的续跑上下文', () => {
  const dir = tmpDir();
  try {
    const t = new TranscriptStore(dir, 'resume');
    t.start('做稳压电路', 'qwen', dir);
    t.step(0, 'eda_project', { fresh: true }, true, 100, {});
    t.step(1, 'eda_search', { keyword: 'LDO' }, true, 200, {});
    t.step(2, 'eda_place', { lcsc: 'C1' }, false, 50, { code: 'X' });
    t.end(false, '中断', 'eda_place');

    const text = TranscriptStore.summarizeForResume(t.path);
    assert.ok(text, '应生成续跑摘要');
    assert.match(text!, /上次目标：做稳压电路/);
    assert.match(text!, /失败（eda_place）/);
    assert.match(text!, /✔ \[0\] eda_project/);
    assert.match(text!, /最后成功的步骤是 eda_search/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript：空文件返回 null（不误导续跑）', () => {
  const dir = tmpDir();
  try {
    const t = new TranscriptStore(dir, 'empty');
    assert.equal(TranscriptStore.summarizeForResume(t.path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
