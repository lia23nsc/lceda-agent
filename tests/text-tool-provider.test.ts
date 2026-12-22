import test from 'node:test';
import assert from 'node:assert/strict';
import { withTextTools } from '../src/agents/text-tool-provider.ts';
import { createRegistry } from '../src/tools/index.ts';
import type { LlmMessage, LlmProvider } from '../src/agent/types.ts';

test('文本端点不能用被截断的 JSON、混合工具协议或额外字段生成可执行动作', async () => {
  const exposed = createRegistry().list().filter(tool => tool.name === 'eda_inspect');
  const content = '{"tool":"eda_inspect","input":{}}';
  for (const patch of [
    { finishReason: 'length' as const },
    { finishReason: 'unknown' as const },
    { toolCalls: [{ id: 'id', name: 'other', input: {} }] },
    { content: '{"tool":"eda_inspect","input":{},"actions":[]}' },
    { content: '{"final":"ok","input":{}}' },
  ]) {
    let calls = 0;
    const adapter = withTextTools({ id: 'test', async complete() {
      calls++;
      return { content, finishReason: 'stop', toolCalls: [], ...patch };
    }});
    await assert.rejects(adapter.complete([], exposed), /格式|工具/);
    assert.ok(calls <= 2);
  }
});

test('纯文本端点以同一工具契约调用，格式失败后最多重试一次', async () => {
  const sent: LlmMessage[][] = [];
  const replies = ['{"tool":"未开放","input":{}}', '{"tool":"eda_inspect","input":{}}', '{"final":"已核对"}'];
  const base: LlmProvider = {
    id: 'chat-only',
    async complete(messages, tools) {
      assert.deepEqual(tools, []);
      assert.ok(messages.every(message => message.role !== 'tool'));
      sent.push([...messages]);
      return { content: replies.shift()!, toolCalls: [], finishReason: 'stop' };
    },
  };
  const exposed = createRegistry().list().filter(tool => tool.name === 'eda_inspect');
  const adapter = withTextTools(base);
  const first = await adapter.complete([{ role: 'system', content: '硬件设计' }], exposed);
  assert.equal(first.toolCalls[0]?.name, 'eda_inspect');
  const last = await adapter.complete([
    { role: 'assistant', content: '', toolCalls: first.toolCalls },
    { role: 'tool', name: 'eda_inspect', toolCallId: first.toolCalls[0]!.id, content: '{"ok":true}' },
  ], exposed);
  assert.equal(last.content, '已核对');
  assert.equal(sent.length, 3);
  assert.match(sent[2]!.at(-1)!.content, /toolResult/);
});

test('关闭工具后仍将历史调用和结果转为纯文本，允许直接回答', async () => {
  const adapter = withTextTools({
    id: 'chat-only',
    async complete(messages, tools) {
      assert.deepEqual(tools, []);
      assert.deepEqual(messages.map(m => m.role), ['assistant', 'user']);
      assert.match(messages[0]!.content, /read_fixture/);
      assert.match(messages[1]!.content, /marker123/);
      return { content: 'marker123', finishReason: 'stop', toolCalls: [] };
    },
  });
  const response = await adapter.complete([
    { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read_fixture', input: {} }] },
    { role: 'tool', name: 'read_fixture', toolCallId: '1', content: 'marker123' },
  ], []);
  assert.equal(response.content, 'marker123');
});
