import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop } from '../src/agent/loop.ts';
import { Session, ToolRegistry } from '../src/agent/session.ts';
import type { LlmProvider } from '../src/agent/types.ts';

test('工具写入后立即持久化，运行结束前就能加载 EDA 上下文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-checkpoint-'));
  try {
    const session = Session.create(dir);
    const registry = new ToolRegistry();
    registry.register({
      name: 'eda_fake', title: '准备工程', description: '记录测试工程标识',
      inputSchema: { type: 'object' }, idempotent: true, implemented: true,
      handler: async (_input, ctx) => {
        ctx.session.state.design = { eda: { projectId: 'fixture', placed: ['R1'] } };
        return { ok: true, data: {} };
      },
    });
    let turn = 0;
    const provider: LlmProvider = { id: 'fixture', async complete() {
      if (turn++ === 0) return { finishReason: 'tool_calls', content: '',
        toolCalls: [{ id: '1', name: 'eda_fake', input: {} }] };
      assert.deepEqual(Session.open(dir).state.design, { eda: { projectId: 'fixture', placed: ['R1'] } });
      return { finishReason: 'stop', content: '', toolCalls: [] };
    } };
    const result = await new AgentLoop(registry, provider, session, { checkpoint: true }).run('测试工程续跑');
    assert.equal(result.ok, true);
    assert.ok(readdirSync(join(dir, '.wish')).every(file => !file.endsWith('.tmp')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
