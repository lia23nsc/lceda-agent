import assert from 'node:assert/strict';
import test from 'node:test';
import { currentFab } from '../src/agent/delivery.ts';
import type { ProgressStep } from '../src/agent/progress.ts';

const file = (kind: string, path: string, bytes = 100) => ({ kind, path, bytes });
const fabData = {
  gate: { ok: true },
  files: [
    file('gerber', 'build/fab/board.zip'),
    file('bom', 'build/fab/bom.xlsx'),
    file('pickplace', 'build/fab/pick-and-place.csv'),
  ],
};
const step = (tool: string, ok = true, data?: unknown): ProgressStep => ({ tool, ok, data });

test('完整、有效且未标记 unverified 的制造包元数据被识别', () => {
  const bundle = currentFab([step('eda_fab', true, fabData)]);
  assert.deepEqual(bundle, {
    gate: { ok: true },
    files: [
      { kind: 'gerber', path: 'build/fab/board.zip', bytes: 100 },
      { kind: 'bom', path: 'build/fab/bom.xlsx', bytes: 100 },
      { kind: 'pickplace', path: 'build/fab/pick-and-place.csv', bytes: 100 },
    ],
  });
});

test('允许额外 netlist，但返回时只保留三类必需文件', () => {
  const bundle = currentFab([
    step('eda_fab', true, {
      ...fabData,
      files: [...fabData.files, file('netlist', 'build/fab/netlist.txt', 50)],
    }),
  ]);
  assert.deepEqual(bundle?.files.map((entry) => entry.kind), ['gerber', 'bom', 'pickplace']);
});

test('缺种类、重复种类或重复路径均不可交付', () => {
  const missing = [...fabData.files].slice(0, 2);
  const duplicateKind = [...fabData.files, file('gerber', 'build/fab/other.zip')];
  const duplicatePath = [
    file('gerber', 'build/fab/same'),
    file('bom', 'build/fab/same'),
    file('pickplace', 'build/fab/pick-and-place.csv'),
  ];
  for (const files of [missing, duplicateKind, duplicatePath]) {
    assert.equal(currentFab([step('eda_fab', true, { gate: { ok: true }, files })]), null);
  }
});

test('空路径、非正字节、非安全整数和 unverified 都被拒绝', () => {
  const variants = [
    [file('gerber', '', 10), fabData.files[1]!, fabData.files[2]!],
    [file('gerber', 'a', 0), fabData.files[1]!, fabData.files[2]!],
    [file('gerber', 'a', -1), fabData.files[1]!, fabData.files[2]!],
    [file('gerber', 'a', 1.5), fabData.files[1]!, fabData.files[2]!],
  ];
  for (const files of variants) {
    assert.equal(currentFab([step('eda_fab', true, { gate: { ok: true }, files })]), null);
  }
  assert.equal(currentFab([step('eda_fab', true, { ...fabData, unverified: true })]), null);
});

test('失败 gate、空回执和最近一次导出失败都不回退旧包', () => {
  assert.equal(currentFab([step('eda_fab', true, { ...fabData, gate: { ok: false } })]), null);
  assert.equal(currentFab([step('eda_fab', true, {})]), null);
  assert.equal(currentFab([
    step('eda_fab', true, fabData),
    step('eda_fab', false),
  ]), null);
});

test('成功后只进行读取仍保留当前包', () => {
  for (const read of [
    step('eda_pcb_status', true, { ratlines: 0 }),
    step('eda_review', true, { verdict: 'pass', mustFix: [], blocked: [] }),
    step('eda_inspect', true, {}),
    step('eda_search', true, {}),
  ]) {
    assert.ok(currentFab([step('eda_fab', true, fabData), read]));
  }
});

test('导出后发生布局写入或未知工具时旧包失效', () => {
  for (const later of [step('eda_pcb_layout', false), step('eda_pcb_layout', true), step('future_mutation', true)]) {
    assert.equal(currentFab([step('eda_fab', true, fabData), later]), null);
  }
});

test('最新审查失败或明确读到残留飞线时旧包失效', () => {
  for (const later of [
    step('eda_review', true, { verdict: 'fail', mustFix: [], blocked: [] }),
    step('eda_review', true, { verdict: 'pass', mustFix: ['断线'], blocked: [] }),
    step('eda_review', true, { verdict: 'pass', mustFix: [], blocked: ['DRC_UNAVAILABLE'] }),
    step('eda_review', true, { verdict: 'pass', pcb: { drc: { errors: 2 } } }),
    step('eda_review', false),
    step('eda_pcb_status', true, { ratlines: 1 }),
    step('eda_pcb_status', false),
  ]) {
    assert.equal(currentFab([step('eda_fab', true, fabData), later]), null);
  }
});

test('状态读取未知不会被误当成 0，也不会伪造新的成功', () => {
  assert.ok(currentFab([
    step('eda_fab', true, fabData),
    step('eda_pcb_status', true, { ratlines: null }),
  ]));
});
