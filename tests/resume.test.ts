import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSnapshot, saveSnapshot, renderResumeContext, type RunSnapshot } from '../src/agent/resume.ts';

/**
 * 跨会话恢复。
 *
 * 实测问题：Agent 有步数上限，经常跑到一半被截断。虽然中止时会打印进度摘要，
 * 但那只是**输出给人看的文本**——下一次运行完全不知道它存在，只能从头再来。
 *
 * 注入措辞必须保守：同一工程下也可能要做**全新**设计，
 * 所以要说清「相关就接着做，无关就忽略」。
 */

const snap = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  at: '2026-12-08T08:00:00.000Z',
  goal: '做一个 3.3V LDO 稳压板',
  endedBy: 'budget',
  report: {
    headline: '已放 3 个器件，还没连线',
    done: ['工程与图页已建立', '已放置 3 个器件'],
    remaining: ['eda_wiring 连线', 'eda_pcb_sync PCB 网络已同步'],
    nextAction: '下一步：eda_wiring 连线',
  },
  ...over,
});

test('往返：存进去再读出来内容一致', () => {
  const state: unknown = { design: { eda: {} } };
  saveSnapshot(state, snap());
  const back = loadSnapshot(state);
  assert.ok(back);
  assert.equal(back!.goal, '做一个 3.3V LDO 稳压板');
  assert.equal(back!.endedBy, 'budget');
  assert.equal(back!.report.headline, '已放 3 个器件，还没连线');
  assert.deepEqual(back!.report.remaining, ['eda_wiring 连线', 'eda_pcb_sync PCB 网络已同步']);
});

test('读不到 / 结构不对时返回 null（不崩）', () => {
  assert.equal(loadSnapshot(null), null);
  assert.equal(loadSnapshot({}), null);
  assert.equal(loadSnapshot({ design: null }), null);
  assert.equal(loadSnapshot({ design: { eda: {} } }), null);
  assert.equal(loadSnapshot({ design: { eda: { lastRun: { at: 'x' } } } }), null, '缺 report 应是 null');
});

test('保存时保留 state 里已有的其它字段', () => {
  const state = { design: { eda: { sessionId: 'abc', projectId: 'p1' } } };
  saveSnapshot(state, snap());
  const eda = (state as { design: { eda: Record<string, unknown> } }).design.eda;
  assert.equal(eda.sessionId, 'abc', '不能把 sessionId 冲掉');
  assert.equal(eda.projectId, 'p1');
  assert.ok(eda.lastRun, 'lastRun 要写进去');
});

test('注入文本：包含目标、结束方式、已完成、还没做、下一步', () => {
  const text = renderResumeContext(snap());
  assert.match(text, /上次目标/);
  assert.match(text, /做一个 3\.3V LDO 稳压板/);
  assert.match(text, /步数用尽被截断/);
  assert.match(text, /工程与图页已建立/);
  assert.match(text, /eda_wiring 连线/);
  assert.match(text, /下一步：eda_wiring 连线/);
});

test('注入文本：必须同时给出「接着做」和「忽略」两条路', () => {
  const text = renderResumeContext(snap());
  assert.match(text, /相关/, '要说明相关时怎么办');
  assert.match(text, /接着做|不要从头重来/);
  assert.match(text, /全新任务/, '要说明无关时怎么办');
  assert.match(text, /忽略/);
});

test('注入文本：提醒先核对现状，不要盲信进度', () => {
  const text = renderResumeContext(snap());
  assert.match(text, /eda_inspect/, '应让模型先核对现状');
  assert.match(text, /不要盲信|可能被手工改过/);
});

test('不同结束方式有不同的措辞', () => {
  const budget = renderResumeContext(snap({ endedBy: 'budget' }));
  const failed = renderResumeContext(snap({ endedBy: 'failed' }));
  const llm = renderResumeContext(snap({ endedBy: 'llm' }));
  assert.match(budget, /步数用尽/);
  assert.match(failed, /连续失败/);
  assert.match(llm, /模型调用出错/);
  assert.notEqual(budget, failed);
});

test('没有「还没做」时不输出空章节', () => {
  const s = snap({
    report: { headline: '全部完成', done: ['全部'], remaining: [], nextAction: '无' },
  });
  const text = renderResumeContext(s);
  assert.ok(!text.includes('上次还没做：'), '空列表不该留标题');
});

test('没完成项过多时截断（避免注入太长）', () => {
  const many = Array.from({ length: 20 }, (_, i) => `步骤 ${i}`);
  const s = snap({ report: { headline: 'x', done: [], remaining: many, nextAction: 'y' } });
  const text = renderResumeContext(s);
  const bullets = text.split('\n').filter((l) => /^- 步骤 /.test(l));
  assert.ok(bullets.length <= 6, `最多列 6 条，实际 ${bullets.length}`);
});