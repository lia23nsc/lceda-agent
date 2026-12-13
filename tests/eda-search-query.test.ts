import test from 'node:test';
import assert from 'node:assert/strict';
import { explicitLcscCodes } from '../src/tools/eda.ts';

test('含描述的明确料号使用精确查询并去重', () => {
  assert.deepEqual(explicitLcscCodes('USB-C 座 C456012，输出用 C124375 或 c456012'),
    ['C456012', 'C124375']);
});

test('模糊规格和器件名保留词义搜索', () => {
  assert.deepEqual(explicitLcscCodes('LTC456012 IC C1 5.1kΩ C12345-EX'), []);
  assert.deepEqual(explicitLcscCodes('c42'), ['C42']);
});
