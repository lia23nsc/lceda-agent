import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 提示词模块的**加载防线**。
 *
 * 实测踩过两次：在 `EDA_SYSTEM_PROMPT` 这个模板字符串内部又写了裸反引号，
 * 直接把模板打断，模块加载报 `Expected a semicolon`。
 * 而当时的单测全部通过——因为它们没有 import 这个模块。
 *
 * 所以这里强制 import 一次：语法坏了立刻红。
 */

test('Agent 提示词模块能正常加载（防止模板字符串被反引号打断）', async () => {
  const m = await import('../src/agents/eda-agent.ts');
  assert.ok(m, '模块应能加载');
});

test('系统提示词内容完整：关键工具都提到了', async () => {
  const m = await import('../src/agents/eda-agent.ts');
  const prompt = (m as { EDA_SYSTEM_PROMPT?: string }).EDA_SYSTEM_PROMPT;
  assert.ok(typeof prompt === 'string' && prompt.length > 1000, '提示词应该是一段长文本');

  // 这些工具是流程里的关键环节，缺了 Agent 就会走错
  for (const tool of [
    'eda_search',
    'eda_place',
    'eda_wiring',
    'eda_inspect',
    'eda_review',
    'eda_check_footprint',
    'eda_pcb_route',
    'eda_pcb_fix_pads',
    // 官方引擎 + 设计规则是密引脚板能过 DRC 的前提，提示词不能漏
    'eda_pcb_rules',
    'rulesPreset',
    'engine:"official"',
    // 悬空引脚检查：连接器多脚并联漏一个就会让 PCB 网表对不上
    'floatingPins',
  ]) {
    assert.ok(prompt.includes(tool), `提示词应提到 ${tool}`);
  }
});

test('系统提示词里没有残留的占位符', async () => {
  const m = await import('../src/agents/eda-agent.ts');
  const prompt = (m as { EDA_SYSTEM_PROMPT?: string }).EDA_SYSTEM_PROMPT ?? '';
  // 模板拼接漏写变量时会漏出 ${...} 或 undefined
  assert.ok(!prompt.includes('${'), '不该有未展开的模板占位符');
  assert.ok(!prompt.includes('undefined'), '不该出现 undefined');
});

test('飞线没有“少量可接受”的例外，必须读到 0 才能制造', async () => {
  const m = await import('../src/agents/eda-agent.ts');
  const prompt = (m as { EDA_SYSTEM_PROMPT?: string }).EDA_SYSTEM_PROMPT ?? '';
  assert.ok(!prompt.includes('N ≤ 5'), '不得保留少量飞线可继续导出的旧规则');
  assert.match(prompt, /任何非零飞线都不能制造/);
  assert.match(prompt, /明确读到 0 条飞线/);
});
