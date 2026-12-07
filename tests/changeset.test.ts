import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fingerprint,
  compareFingerprints,
  savePlan,
  loadPlan,
  type ChangePlan,
} from '../src/kernel/changeset/index.ts';

const CLIENT = '1f0f511a4641034c';

function doc(uuid: string, docType: string, atoms: string[]): string {
  return [
    `{"type":"DOCHEAD","ticket":1}||{"docType":"${docType}","client":"${CLIENT}","uuid":"${uuid}","updateTime":1,"version":"1"}|`,
    ...atoms,
  ].join('\n');
}
function atom(type: string, id: string, payload: unknown): string {
  return `{"type":"${type}","id":"${id}","ticket":2}||${JSON.stringify(payload)}|`;
}

test('指纹 key 含文档 uuid：不同文档的 META 不会撞 key', () => {
  const a = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('META', 'META', { title: 'A' })]);
  const b = doc('bbbbbbbbbbbbbbbb', 'SYMBOL', [atom('META', 'META', { title: 'B' })]);
  const fp = fingerprint([a, b].join('\n'));
  const keys = Object.keys(fp);
  assert.equal(keys.length, 2, '两个文档的 META 应有各自的 key');
  assert.ok(keys.some((k) => k.startsWith('aaaaaaaaaaaaaaaa|')));
  assert.ok(keys.some((k) => k.startsWith('bbbbbbbbbbbbbbbb|')));
});

test('内容相同的两份文本指纹一致', () => {
  const t = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('PIN', 'p1', { x: 0, y: 0 })]);
  assert.deepEqual(fingerprint(t), fingerprint(t));
});

test('内容变化导致指纹变化', () => {
  const t1 = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('PIN', 'p1', { x: 0, y: 0 })]);
  const t2 = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('PIN', 'p1', { x: 1, y: 0 })]);
  const d = compareFingerprints(fingerprint(t1), fingerprint(t2));
  assert.equal(d.changed.length, 1);
  assert.equal(d.added.length, 0);
});

test('新增器件 → 只算 added，旧图元全部 unchanged', () => {
  const oldText = [
    doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('PIN', 'p1', { x: 0, y: 0 }), atom('PIN', 'p2', { x: 10, y: 0 })]),
  ].join('\n');
  const newText = [
    oldText,
    doc('bbbbbbbbbbbbbbbb', 'SYMBOL', [atom('PIN', 'q1', { x: 0, y: 0 })]),
  ].join('\n');

  const d = compareFingerprints(fingerprint(oldText), fingerprint(newText));
  assert.equal(d.changed.length, 0, '旧图元不应被改写');
  assert.equal(d.added.length, 1);
  assert.equal(d.unchanged.length, 2);
});

test('删除图元 → 只算 removed', () => {
  const oldText = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [
    atom('PIN', 'p1', { x: 0, y: 0 }),
    atom('PIN', 'p2', { x: 10, y: 0 }),
  ]);
  const newText = doc('aaaaaaaaaaaaaaaa', 'SYMBOL', [atom('PIN', 'p1', { x: 0, y: 0 })]);
  const d = compareFingerprints(fingerprint(oldText), fingerprint(newText));
  assert.equal(d.removed.length, 1);
  assert.equal(d.changed.length, 0);
  assert.equal(d.unchanged.length, 1);
});

test('变更计划可保存与读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-chg-'));
  const plan: ChangePlan = {
    id: 'chg-test',
    createdAt: '2026-12-05T00:00:00Z',
    request: '换 LDO',
    parts: ['C82942'],
    locksTouched: [],
    baselineRev: 3,
    baseline: { 'a|SYMBOL|PIN|p1': 'abc123' },
  };
  savePlan(dir, plan);
  const back = loadPlan(dir, 'chg-test');
  assert.deepEqual(back, plan);
  assert.equal(loadPlan(dir, 'nope'), null);
  rmSync(dir, { recursive: true, force: true });
});
