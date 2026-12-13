import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../src/agent/session.ts';
import { guardEdaProject } from '../src/lceda/project-guard.ts';
import type { ToolContext } from '../src/agent/types.ts';

test('目标工程不一致或未能回读时拒绝 PCB 写入', async () => {
  const ctx = { session: { state: { design: { eda: { sessionId: 'cli', projectId: 'target' } } } } } as ToolContext;
  let active: string | undefined = 'another';
  let executed = 0;
  const registry = new ToolRegistry((name, context) => guardEdaProject(name, context, async id => {
    assert.equal(id, 'cli');
    return active;
  }));
  registry.register({ name: 'eda_pcb_layout', title: 'layout', description: 'layout', inputSchema: { type: 'object' },
    implemented: true, idempotent: false, handler: async () => { executed++; return {ok: true, data: {}}; } });
  for (const id of ['another', undefined]) {
    active = id;
    const result = await registry.call('eda_pcb_layout', {}, ctx);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'EDA_PROJECT_MISMATCH');
  }
  assert.equal(executed, 0);
  active = 'target';
  assert.equal((await registry.call('eda_pcb_layout', {}, ctx)).ok, true);
  assert.equal(executed, 1);
});
