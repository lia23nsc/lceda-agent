import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ratlineCount,
  readRatlineCount,
  routingState,
} from '../src/agent/workflow-checks.ts';

test('明确的 0 与 complete:true 才表示布线完成', () => {
  assert.equal(routingState({ ratlinesAfter: 0, complete: true }), 'complete');
});

test('正飞线优先于矛盾的 complete:true', () => {
  for (const ratlinesAfter of [1, 2, 5, 6]) {
    assert.equal(routingState({ ratlinesAfter, complete: true }), 'incomplete');
    assert.equal(routingState({ ratlinesAfter, complete: false }), 'incomplete');
  }
});

test('0 但完成标记为 false 仍表示未完成', () => {
  assert.equal(routingState({ ratlinesAfter: 0, complete: false }), 'incomplete');
});

test('缺失、null、负数、小数和字符串都是未知', () => {
  for (const data of [
    {},
    { ratlinesAfter: null, complete: true },
    { ratlinesAfter: -1, complete: true },
    { ratlinesAfter: 1.5, complete: true },
    { ratlinesAfter: '0', complete: true },
    { ratlinesAfter: 0 },
  ]) {
    assert.equal(routingState(data), 'unknown');
  }
});

test('只有官方 items 数组可以换算飞线数量', () => {
  assert.equal(ratlineCount({ items: [] }), 0);
  assert.equal(ratlineCount({ items: [{}, {}] }), 2);
  assert.equal(ratlineCount({}), null);
  assert.equal(ratlineCount(null), null);
  assert.equal(ratlineCount({ items: '2' }), null);
});

test('读取异常报告未知，不回落为 0', () => {
  assert.equal(readRatlineCount(() => ({ items: [] })), 0);
  assert.equal(readRatlineCount(() => {
    throw new Error('API unavailable');
  }), null);
});
