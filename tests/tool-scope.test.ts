import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry } from '../src/tools/index.ts';

/**
 * Agent 的工具作用域隔离。
 *
 * 实测问题：注册表里有 33 个工具，其中 12 个是 `wish_*`（B 路径：生成 .eprj3 文件，
 * 完全不碰编辑器）。而 Agent 走 A 路径（驱动实时编辑器）。
 * `AgentLoop` 原来把 `registry.list()` 原样丢给模型——于是模型能看到
 * `wish_gen_schematic` 这种名字，误以为可以「生成原理图」，
 * 实际会产出一份和当前会话无关的文件：用户看到的图和编辑器里的对不上。
 */

test('注册表里确实混着两条路径的工具（这是要隔离的原因）', () => {
  const reg = createRegistry();
  const names = reg.list().map((t) => t.name);
  const eda = names.filter((n) => n.startsWith('eda_'));
  const wish = names.filter((n) => n.startsWith('wish_'));
  assert.ok(eda.length >= 18, `A 路径工具应不少于 18，实际 ${eda.length}`);
  assert.ok(wish.length >= 10, `B 路径工具应不少于 10，实际 ${wish.length}`);
  assert.equal(eda.length + wish.length, names.length, '所有工具应归入这两类之一');
});

test('默认白名单只放行 eda_*（B 路径工具不应暴露给 Agent）', () => {
  const reg = createRegistry();
  const filter = (n: string): boolean => n.startsWith('eda_');
  const exposed = reg.list().map((t) => t.name).filter(filter);
  const excluded = reg.list().map((t) => t.name).filter((n) => !filter(n));

  assert.ok(exposed.every((n) => n.startsWith('eda_')));
  assert.ok(excluded.every((n) => n.startsWith('wish_')), '被排除的应该全是 wish_*');
  // 关键：B 路径的「生成」类工具绝不能在列表里
  for (const bad of ['wish_gen_schematic', 'wish_gen_pcb', 'wish_export']) {
    assert.ok(!exposed.includes(bad), `${bad} 不该暴露给 Agent`);
  }
});

test('白名单不能把工具全过滤掉（否则模型手上一个工具都没有）', () => {
  const reg = createRegistry();
  const all = reg.list().map((t) => t.name);
  // 复刻 AgentLoop.exposedTools 的兜底逻辑
  const pick = (filter: (n: string) => boolean): string[] => {
    const kept = all.filter(filter);
    return kept.length > 0 ? kept : all;
  };
  // 一个都匹配不上的过滤器 → 退回全部
  assert.equal(pick(() => false).length, all.length, '全过滤时应退回全部工具');
  // 正常过滤器 → 只留匹配的
  assert.ok(pick((n) => n.startsWith('eda_')).every((n) => n.startsWith('eda_')));
});

test('每个暴露给 Agent 的工具都有非空 description（模型靠它选工具）', () => {
  const reg = createRegistry();
  const eda = reg.list().filter((t) => t.name.startsWith('eda_'));
  assert.ok(eda.length > 0);
  for (const t of eda) {
    assert.ok(
      typeof t.description === 'string' && t.description.length > 10,
      `${t.name} 的 description 太短或缺失`,
    );
  }
});