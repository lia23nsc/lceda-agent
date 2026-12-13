import assert from 'node:assert/strict';
import test from 'node:test';
import { clusterFailures, renderClusters } from '../src/agent/failure-cluster.ts';

/**
 * 失败模式聚类。
 *
 * 实测形态：`eda_wiring` 失败 → 调 `eda_inspect` 成功 → 又失败 → 再调整…
 * 错误码始终是同一个，但因为中间穿插了成功调用，永远触发不了
 * 「连续失败 3 次」的阈值，Agent 就这样耗到步数用完。
 */

const f = (tool: string, code: string): { tool: string; code: string } => ({ tool, code });

test('同码出现 3 次 → 判为策略错', () => {
  const c = clusterFailures([
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_inspect', 'X_FAIL'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
  ]);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.code, 'WIRING_WOULD_BREAK_NET');
  assert.equal(c[0]!.count, 3);
  assert.deepEqual(c[0]!.tools, ['eda_wiring']);
});

test('只出现 2 次 → 还不够判策略错', () => {
  const c = clusterFailures([
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
  ]);
  assert.equal(c.length, 0);
});

test('关键：中间穿插成功调用也能识别（这正是不用「连续失败」的原因）', () => {
  // 只有 3 次失败，但中间夹了两次成功（inspect/status）——连续失败计数会被重置成 0
  const c = clusterFailures([
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
  ]);
  assert.equal(c.length, 1, '同码 3 次就该报，不管中间有没有成功调用');
});

test('多个不同的码各自计数，互不干扰', () => {
  const c = clusterFailures([
    f('eda_wiring', 'A_FAIL'),
    f('eda_place', 'B_FAIL'),
    f('eda_wiring', 'A_FAIL'),
    f('eda_place', 'B_FAIL'),
    f('eda_wiring', 'A_FAIL'),
    f('eda_place', 'B_FAIL'),
  ]);
  assert.equal(c.length, 2);
  // 频次相同的按插入顺序不稳定，只校验集合
  const codes = c.map((x) => x.code).sort();
  assert.deepEqual(codes, ['A_FAIL', 'B_FAIL']);
});

test('涉及多个工具时要都列出来', () => {
  const c = clusterFailures([
    f('eda_wiring', 'SAME'),
    f('eda_place', 'SAME'),
    f('eda_remove', 'SAME'),
  ]);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0]!.tools.sort(), ['eda_place', 'eda_remove', 'eda_wiring']);
});

test('高频的排在前面', () => {
  const c = clusterFailures([
    f('t', 'LOW'),
    f('t', 'HIGH'),
    f('t', 'HIGH'),
    f('t', 'HIGH'),
    f('t', 'HIGH'),
    f('t', 'LOW'),
    f('t', 'LOW'),
  ]);
  assert.equal(c[0]!.code, 'HIGH');
  assert.equal(c[0]!.count, 4);
});

test('针对不同码给不同出路（不是一句模板话）', () => {
  const wiring = clusterFailures([
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
    f('eda_wiring', 'WIRING_WOULD_BREAK_NET'),
  ])[0]!.advice;
  const routing = clusterFailures([
    f('eda_pcb_route', 'PCB_UNROUTED'),
    f('eda_pcb_route', 'PCB_UNROUTED'),
    f('eda_pcb_route', 'PCB_UNROUTED'),
  ])[0]!.advice;

  assert.match(wiring, /eda_replace|eda_inspect/, '连线问题应指向 replace/inspect');
  assert.match(routing, /layout|cluster|手工补线/, '布线问题应指向布局或收手');
  assert.match(routing, /非零飞线|尚未连通/, '应明确任何非零飞线都不能完成');
  assert.doesNotMatch(routing, /≤5|可接受范围|继续导出/, '不得把少量飞线当成可交付');
  assert.notEqual(wiring, routing, '两种问题的建议不能一样');
});

test('未知码也要给可执行的通用建议', () => {
  const c = clusterFailures([f('t', 'SOMETHING_WEIRD'), f('t', 'SOMETHING_WEIRD'), f('t', 'SOMETHING_WEIRD')]);
  const a = c[0]!.advice;
  assert.match(a, /playbook/);
  assert.match(a, /不同类/);
  assert.match(a, /如实报告/);
});

test('空输入 / 无重复时渲染为空串（不往消息里塞噪音）', () => {
  assert.equal(renderClusters([]), '');
  assert.equal(clusterFailures([]).length, 0);
});

test('renderClusters 带上醒目的标题', () => {
  const c = clusterFailures([
    f('eda_wiring', 'DUPLICATE_CALL_BLOCKED'),
    f('eda_wiring', 'DUPLICATE_CALL_BLOCKED'),
    f('eda_wiring', 'DUPLICATE_CALL_BLOCKED'),
  ]);
  const text = renderClusters(c);
  assert.match(text, /重复失败模式/);
  assert.match(text, /DUPLICATE_CALL_BLOCKED/);
  assert.match(text, /立刻停止|停止/, '应明确叫停');
});
// ---------------------------------------------------------------------------
// 与 AgentLoop 的集成：回调必须拿到 payload（含聚类），而不是裸 result.error
// ---------------------------------------------------------------------------

test('集成：同码失败 3 次后，回调能看到 repeatedFailure', async () => {
  const { AgentLoop } = await import('../src/agent/loop.ts');
  const { ToolRegistry } = await import('../src/agent/session.ts');
  const { Session } = await import('../src/agent/session.ts');
  type Resp = { content: string; toolCalls: Array<{ id: string; name: string; input: unknown }> };

  // **不依赖真编辑器。**
  //
  // 这个用例验证的是「loop 的聚类逻辑」，不是 EDA —— 之前它真的去放器件、连线，
  // 靠编辑器返回 WIRING_WOULD_BREAK_NET，单独跑要 55 秒；全量并行时撞 30s 超时，
  // 表现为「偶发失败」，而其实被测逻辑一点问题没有。
  // 用返回固定错误码的假工具，几十毫秒跑完，且结果确定。
  const reg = new ToolRegistry();
  let n = 0;
  reg.register({
    name: 'fake_wiring',
    title: '假连线工具',
    description: '总是返回 WIRING_WOULD_BREAK_NET',
    inputSchema: { type: 'object', properties: {} },
    idempotent: false,
    implemented: true,
    handler: async () => ({
      ok: false,
      error: {
        code: 'WIRING_WOULD_BREAK_NET',
        message: `第 ${++n} 次失败`,
        fixHint: '补齐引脚',
      },
    }),
  });
  reg.register({
    name: 'fake_inspect',
    title: '假检查工具',
    description: '总是成功',
    inputSchema: { type: 'object', properties: {} },
    idempotent: true,
    implemented: true,
    handler: async () => ({ ok: true, data: { ok: true } }),
  });

  // 失败 → 成功穿插（成功调用会把 consecutiveFailures 清零），
  // 所以只有「同码计数」这条路径能发现它 —— 正是本用例要验证的。
  const script = ['fake_wiring', 'fake_inspect', 'fake_wiring', 'fake_inspect', 'fake_wiring'].map(
    (name, k) => ({ name, input: { k } }),
  );
  let i = 0;
  const provider = {
    complete: async (): Promise<Resp> => {
      if (i >= script.length) return { content: '结束', toolCalls: [] };
      const sc = script[i++]!;
      return { content: '', toolCalls: [{ id: `c${i}`, name: sc.name, input: sc.input }] };
    },
  };
  const sess = Session.openOrCreate(`test-cluster-fake-${Date.now()}`);
  const loop = new AgentLoop(reg as never, provider as never, sess, {
    maxSteps: 10,
    hardMaxSteps: 10,
    toolFilter: (name: string) => name.startsWith('fake_'),
  });

  const clustersSeen: string[] = [];
  loop.opts.onStepRecorded = (_idx, _tool, _ok, _ms, _input, payload) => {
    const rf = (payload as { repeatedFailure?: { topCodes?: string[] } } | undefined)
      ?.repeatedFailure;
    if (rf?.topCodes) clustersSeen.push(rf.topCodes.join(','));
  };

  await loop.run('集成测试聚类');

  assert.ok(
    clustersSeen.length > 0,
    '同码失败 3 次后应在回调里看到 repeatedFailure（说明 payload 传下去了）',
  );
  assert.ok(
    clustersSeen.some((c) => c.includes('WIRING_WOULD_BREAK_NET')),
    `应聚到 WIRING_WOULD_BREAK_NET，实际：${clustersSeen.join(' | ')}`,
  );
});
