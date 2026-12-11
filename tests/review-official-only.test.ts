import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * A 路径的 eda_review 只认官方 DRC。
 *
 * 背景：实测同一块 Type-C 板，自研 DRC 说 pass 0 错误，官方 DRC 说 fail 13 错误
 * （9 个未连接 + 网表不一致）。自研一直漏报，后果是 Agent 据此认为可以交付废板。
 *
 * 所以约定：
 *   · 官方 DRC 可用 → 用它的结论
 *   · 官方 DRC 不可用 → 判 fail、说明「PCB 未验证」，**不退回自研**
 *
 * 这条测试按源码文本约束，因为它防的是「以后有人又把兜底加回来」。
 */

const SRC = 'src/tools/eda-review.ts';

test('eda_review 不再调用自研 DRC', () => {
  const text = readFileSync(SRC, 'utf-8');
  assert.ok(!/runDrcOnGeometry/.test(text.replace(/\/\/.*$/gm, '')), 'A 路径 review 里不应再调用 runDrcOnGeometry');
  assert.ok(!/from '\.\.\/kernel\/checker\/drc\.ts'/.test(text), 'A 路径 review 不应再导入自研 DRC');
});

test('官方 DRC 不可用时判 fail，而不是 warn', () => {
  const text = readFileSync(SRC, 'utf-8');
  // 必须有 DRC_UNAVAILABLE 这个 blocked 项
  assert.match(text, /code:\s*'DRC_UNAVAILABLE'/);
  // 必须有把未验证判成 fail 的逻辑
  assert.match(text, /DRC_UNAVAILABLE[\s\S]{0,200}result\.verdict\s*=\s*'fail'/);
});

test('drc.source 只有 official 和 unavailable 两种，没有 local', () => {
  const text = readFileSync(SRC, 'utf-8');
  assert.match(text, /source\?:\s*'official'\s*\|\s*'unavailable'/);
  assert.ok(!/drcSource\s*=\s*'local'/.test(text), '不应再有 local 这个来源');
});
