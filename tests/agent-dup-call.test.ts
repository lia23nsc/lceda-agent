import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentLoop } from '../src/agent/loop.ts';
import { createRegistry } from '../src/tools/index.ts';
import type { LlmMessage, LlmProvider, LlmResponse } from '../src/agent/types.ts';
import { Session } from '../src/agent/session.ts';

/**
 * 重复调用硬拦截。
 *
 * 实测踩过：`eda_wiring` 因 WIRING_WOULD_BREAK_NET 失败后，Agent 用**完全相同的参数**
 * 又调了一次——而那次返回的 fixHint 里明明写着「结果不会变，只会白耗步数」。
 * playbook 的劝阻靠不住，模型就是会重试。所以必须在 loop 层直接挡掉。
 */

/** 只按脚本依次返回 tool_calls 的假 provider */
function scriptedProvider(script: Array<{ name: string; input: unknown }>): LlmProvider {
  let i = 0;
  return {
    complete: async (_messages: LlmMessage[]): Promise<LlmResponse> => {
      if (i >= script.length) {
        return { content: '结束', toolCalls: [] };
      }
      const s = script[i++]!;
      return {
        content: '',
        toolCalls: [{ id: `c${i}`, name: s.name, input: s.input }],
      };
    },
  };
}

function freshSession(): Session {
  return Session.openOrCreate(`test-dup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test('原样重试会被拦截，返回 DUPLICATE_CALL_BLOCKED', async () => {
  // 连续两次完全相同的 eda_place 参数（第一次会因无工程失败或成功都行，
  // 这里用必然失败的场景：没有 eda_project 直接 place）
  const registry = createRegistry();
  const loop = new AgentLoop(
    registry,
    scriptedProvider([
      { name: 'eda_place', input: { lcsc: 'C9900014224', x: 100, y: 100 } },
      { name: 'eda_place', input: { lcsc: 'C9900014224', x: 100, y: 100 } }, // 原样重试
    ]),
    freshSession(),
    { maxSteps: 5 },
  );
  const r = await loop.run('测试重复拦截');
  const blocked = r.steps.find(
    (s) => !s.result.ok && s.result.error?.code === 'DUPLICATE_CALL_BLOCKED',
  );
  assert.ok(blocked, `应该拦下第二次调用，实际步骤：${r.steps.map((s) => s.tool + ':' + (s.result.ok ? 'ok' : s.result.error?.code)).join(', ')}`);
  assert.match(blocked!.result.error!.message, /参数完全相同/);
  assert.match(String(blocked!.result.error!.fixHint), /eda_inspect|换策略/);
});

test('参数不同就不拦（改了参数要允许正常重试）', async () => {
  const registry = createRegistry();
  const loop = new AgentLoop(
    registry,
    scriptedProvider([
      { name: 'eda_place', input: { lcsc: 'C9900014224', x: 100, y: 100 } },
      { name: 'eda_place', input: { lcsc: 'C9900014224', x: 300, y: 300 } }, // 坐标改了
    ]),
    freshSession(),
    { maxSteps: 5 },
  );
  const r = await loop.run('测试不同参数');
  const blocked = r.steps.filter(
    (s) => !s.result.ok && s.result.error?.code === 'DUPLICATE_CALL_BLOCKED',
  );
  assert.equal(blocked.length, 0, '参数不同不该被拦');
});

test('参数里键的顺序不同也应认为是同一次调用', async () => {
  const registry = createRegistry();
  const loop = new AgentLoop(
    registry,
    scriptedProvider([
      { name: 'eda_place', input: { lcsc: 'C9900014224', x: 100, y: 100 } },
      { name: 'eda_place', input: { y: 100, x: 100, lcsc: 'C9900014224' } }, // 键序不同
    ]),
    freshSession(),
    { maxSteps: 5 },
  );
  const r = await loop.run('测试键序');
  const blocked = r.steps.filter(
    (s) => !s.result.ok && s.result.error?.code === 'DUPLICATE_CALL_BLOCKED',
  );
  assert.equal(blocked.length, 1, '键序不同但内容相同，应判为重复');
});

// ---------------------------------------------------------------------------
// 超步数中止：改用假工具，不依赖编辑器
//
// 原来它真的连调 30 次 eda_project。编辑器状态不对时 eda_project 会连续失败，
// 循环走的是「连续失败中止」而不是「超步数」，failedAt 变成工具名，断言就挂了。
// 要验证的是「超步数中止时摘要带进度」，和 EDA 无关。
// ---------------------------------------------------------------------------

test('超步数中止时带可续做的进度', async () => {
  const { ToolRegistry } = await import('../src/agent/session.ts');
  type Resp = { content: string; toolCalls: Array<{ id: string; name: string; input: unknown }> };

  const reg = new ToolRegistry();
  // 一个总是成功、但不算任何进度的工具：循环只会因步数用尽而停
  reg.register({
    name: 'fake_idle',
    title: '空转工具',
    description: '总是成功，不产生里程碑',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async () => ({ ok: true, data: { ok: true } }),
  });

  let i = 0;
  const provider = {
    complete: async (): Promise<Resp> => ({
      content: '',
      toolCalls: [{ id: 'c' + ++i, name: 'fake_idle', input: { i } }],
    }),
  };
  const sess = Session.openOrCreate(`test-budget-${Date.now()}`);
  const loop = new AgentLoop(reg as never, provider as never, sess, {
    maxSteps: 3,
    hardMaxSteps: 4,
    stallSteps: 1,
    toolFilter: (name: string) => name === 'fake_idle',
  });

  const r = await loop.run('测试进度摘要');
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 'maxSteps', '应当是步数用尽而停，不是连续失败');
  assert.match(r.summary, /进度：/, '中止摘要必须带进度');
  assert.match(r.summary, /还没做/, '应列出还没做的里程碑');
});
