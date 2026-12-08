import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { splitPartDocs } from '../src/lceda/import-part.ts';
import { localPartPath } from '../src/lib/partlib/local-lib.ts';

test('切分：.part.eprj3 能拆成 SYMBOL / FOOTPRINT / DEVICE 三个文档', () => {
  const p = localPartPath('C1525');
  if (!existsSync(p)) {
    console.log('  （本地库没有 C1525，跳过）');
    return;
  }
  const docs = splitPartDocs(readFileSync(p, 'utf-8'));
  const types = docs.map((d) => d.type).sort();
  assert.deepEqual(types, ['DEVICE', 'FOOTPRINT', 'SYMBOL'], `实际：${types.join(',')}`);
  for (const d of docs) {
    assert.ok(d.uuid, `${d.type} 应带 uuid`);
    assert.ok(d.source.length > 0, `${d.type} 应有记录`);
    // 每条记录都是「{头}||{体}|」形式
    for (const line of d.source.split('\n')) {
      if (!line.trim()) continue;
      assert.ok(line.includes('}||'), `记录行格式不对：${line.slice(0, 60)}`);
    }
  }
});

test('切分：空内容不崩', () => {
  assert.deepEqual(splitPartDocs(''), []);
  assert.deepEqual(splitPartDocs('不是记录流'), []);
});

test('切分：坏行被跳过，不影响其余', () => {
  const good = '{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","uuid":"abc"}|';
  const bad = '这不是JSON';
  const docs = splitPartDocs(`${good}\n${bad}\n${good.replace('abc', 'def')}`);
  // 两行好的都在
  assert.equal(docs.filter((d) => d.type === 'SYMBOL').length, 2);
});
