import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateSpec, isSpecUsable, type ProductSpec } from '../src/ir/spec.ts';

const ROOT = resolve(import.meta.dirname, '..');
const lamp = JSON.parse(
  readFileSync(resolve(ROOT, 'examples/specs/demo-ambient-lamp.json'), 'utf-8'),
) as ProductSpec;

test('示例 Spec 合法', () => {
  const diags = validateSpec(lamp);
  assert.deepEqual(diags.filter((d) => d.severity === 'error'), []);
  assert.ok(isSpecUsable(lamp));
});

test('没有容差的指标必须被拒绝（SPEC_METRIC_INCOMPLETE）', () => {
  const bad = structuredClone(lamp);
  delete (bad.metrics[0] as { tolerance?: unknown }).tolerance;
  const diags = validateSpec(bad);
  const hit = diags.find((d) => d.code === 'SPEC_METRIC_INCOMPLETE');
  assert.ok(hit, '应报 SPEC_METRIC_INCOMPLETE');
  assert.equal(hit!.severity, 'error');
  assert.equal(hit!.path, 'metrics[0].tolerance');
});

test('推断值没有依据必须被拒绝', () => {
  const bad = structuredClone(lamp);
  delete (bad.metrics[2] as { basis?: string }).basis;
  const diags = validateSpec(bad);
  assert.ok(diags.some((d) => d.code === 'SPEC_ASSUMPTION_NO_BASIS'));
});

test('重复功能块 id 必须被拒绝', () => {
  const bad = structuredClone(lamp);
  bad.functions[1]!.id = bad.functions[0]!.id;
  const diags = validateSpec(bad);
  assert.ok(diags.some((d) => d.code === 'SPEC_DUPLICATE_ID'));
});

test('非法工艺层数必须被拒绝', () => {
  const bad = structuredClone(lamp) as unknown as { process: { layers: number } };
  bad.process.layers = 3;
  const diags = validateSpec(bad);
  assert.ok(diags.some((d) => d.code === 'SPEC_PROCESS_INVALID'));
});

test('空对象被拒绝', () => {
  assert.ok(validateSpec({}).length > 0);
  assert.ok(validateSpec(null).length > 0);
});
