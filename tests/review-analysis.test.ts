import assert from 'node:assert/strict';
import test from 'node:test';
import {
  groupFixes,
  analyzeReview,
  nextRounds,
  type FixItem,
} from '../src/kernel/checker/review-analysis.ts';

/**
 * 审查结果归组。
 *
 * `eda_review` 原来只给平铺的 mustFix 数组，Agent 只能逐条修。
 * 实测真正卡人的是两种情况：
 *  ① 8 条里 6 条同属一类 —— 该做的是「一件事」，不是逐条修
 *  ② 上一轮有、这一轮还在 —— 上一轮的修法无效，继续同样思路只是烧步数
 */

const f = (code: string, area = 'pcb', hint?: string): FixItem => ({
  area,
  code,
  message: `${code} 的具体消息`,
  ...(hint ? { fixHint: hint } : {}),
});

test('分组：同类合并、按数量降序', () => {
  const g = groupFixes([
    f('A'),
    f('B'),
    f('A'),
    f('A'),
    f('B'),
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0]!.code, 'A');
  assert.equal(g[0]!.count, 3);
  assert.equal(g[1]!.code, 'B');
  assert.equal(g[1]!.count, 2);
});

test('分组：组的 fixHint 取组内第一条非空的', () => {
  const g = groupFixes([f('A'), f('A', 'pcb', '这里有出路')]);
  assert.equal(g[0]!.fixHint, '这里有出路');
});

test('分组：空输入返回空数组', () => {
  assert.deepEqual(groupFixes([]), []);
});

test('主要矛盾：占比过半且 >=3 条才判', () => {
  // 6/8 = 75%，>=3 条 → 是主要矛盾
  const items = [
    ...Array.from({ length: 6 }, () => f('DRC_TRACE_SPACING', 'pcb', '减小线宽或拉开器件')),
    f('PCB_UNROUTED'),
    f('DRC_BOARD_EDGE'),
  ];
  const a = analyzeReview(items);
  assert.ok(a.dominant, '应该识别出主要矛盾');
  assert.equal(a.dominant!.code, 'DRC_TRACE_SPACING');
  assert.equal(a.dominant!.count, 6);
  assert.match(a.advice, /主要矛盾/);
  assert.match(a.advice, /减小线宽/, '应带上该类问题的出路');
});

test('没有主要矛盾：几类各占一点时不硬指', () => {
  const items = [f('A'), f('B'), f('C'), f('D')];
  const a = analyzeReview(items);
  assert.equal(a.dominant, undefined, '平均分布时不该硬说「主要矛盾」');
});

test('只有 2 条时不判主要矛盾（样本太小）', () => {
  const a = analyzeReview([f('A'), f('A')]);
  assert.equal(a.dominant, undefined);
});

test('修了没修好：上一轮有、这一轮还在 → 轮次递增', () => {
  const items = [f('PCB_UNROUTED'), f('DRC_BOARD_EDGE')];
  const a = analyzeReview(items, ['PCB_UNROUTED', 'DRC_BOARD_EDGE'], {
    PCB_UNROUTED: 2,
    DRC_BOARD_EDGE: 1,
  });
  assert.equal(a.persistent.length, 2);
  const unrouted = a.persistent.find((p) => p.code === 'PCB_UNROUTED')!;
  assert.equal(unrouted.rounds, 3, '已经 2 轮的，这轮应是第 3 轮');
  assert.match(a.advice, /连续 3 轮没修掉/);
  assert.match(a.advice, /换方向/);
});

test('修好了的会被列进 resolved', () => {
  const a = analyzeReview([f('B')], ['A', 'B'], { A: 1, B: 1 });
  assert.deepEqual(a.resolved, ['A']);
  assert.match(a.advice, /已修掉：A/);
});

test('完全通过时给「可以继续」', () => {
  const a = analyzeReview([], ['A'], { A: 1 });
  assert.equal(a.total, 0);
  assert.equal(a.dominant, undefined);
  assert.match(a.advice, /没有问题/);
  assert.deepEqual(a.resolved, ['A'], '上一轮的问题全没了');
});

test('nextRounds：还在的继续累加，新出现的从 1 开始', () => {
  const a = analyzeReview([f('A'), f('B')], ['A'], { A: 2 });
  const nr = nextRounds(a, { A: 2 });
  assert.equal(nr.A, 3, 'A 上轮就有，这轮累加成 3');
  assert.equal(nr.B, 1, 'B 是新出现的，从 1 开始');
});

test('nextRounds：消失的 code 不该留在计数里', () => {
  const a = analyzeReview([f('B')], ['A', 'B'], { A: 5, B: 1 });
  const nr = nextRounds(a, { A: 5, B: 1 });
  assert.equal(nr.A, undefined, 'A 已经修掉了，不该继续计数');
  assert.ok(nr.B !== undefined);
});

test('反复出现的可执行建议要带该类的 fixHint', () => {
  const items = [f('PCB_UNROUTED', 'pcb', '拉开器件间距后重布')];
  const a = analyzeReview(items, ['PCB_UNROUTED'], { PCB_UNROUTED: 1 });
  assert.match(a.advice, /拉开器件间距后重布/, '建议里要给出具体出路，不能只说「换方向」');
});