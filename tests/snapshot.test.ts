import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotStore } from '../src/agent/snapshot.ts';

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wish-snap-'));
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: 1 }), 'utf-8');
  mkdirSync(join(dir, 'build'), { recursive: true });
  writeFileSync(join(dir, 'build', 'proj.eprj3'), 'line1\n', 'utf-8');
  return dir;
}

test('提交快照：记录文件清单与总大小', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  const meta = store.commit('first')!;
  assert.ok(meta);
  assert.equal(meta.rev, 1);
  assert.equal(meta.parent, null);
  assert.deepEqual(Object.keys(meta.files).sort(), ['build/proj.eprj3', 'spec.json']);
  assert.ok(meta.totalBytes > 0);
  assert.equal(store.head(), 1);
  rmSync(dir, { recursive: true, force: true });
});

test('内容未变时不产生新版本（避免空版本噪声）', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('a');
  const second = store.commit('b');
  assert.equal(second, null);
  assert.equal(store.list().length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('内容变化产生新版本，且 parent 指向上一个', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('a');
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: 2 }), 'utf-8');
  const m2 = store.commit('b')!;
  assert.equal(m2.rev, 2);
  assert.equal(m2.parent, 1);
  assert.equal(store.head(), 2);
  rmSync(dir, { recursive: true, force: true });
});

test('回滚：恢复旧内容，并删除该版本不存在的文件', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('v1');

  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: 2 }), 'utf-8');
  writeFileSync(join(dir, 'extra.txt'), 'new file', 'utf-8');
  store.commit('v2');

  const r = store.restore(1);
  assert.equal(r.restored, 2);
  assert.equal(r.removed, 1);
  assert.equal(readFileSync(join(dir, 'spec.json'), 'utf-8'), JSON.stringify({ v: 1 }));
  assert.equal(existsSync(join(dir, 'extra.txt')), false, 'v1 里没有的文件应被删除');
  assert.equal(store.head(), 1);
  rmSync(dir, { recursive: true, force: true });
});

test('回滚不存在的版本会报错', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('a');
  assert.throws(() => store.restore(99), /快照不存在/);
  rmSync(dir, { recursive: true, force: true });
});

test('差异：识别新增 / 修改 / 删除', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('v1');

  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: 2 }), 'utf-8'); // 修改
  writeFileSync(join(dir, 'added.txt'), 'x', 'utf-8'); // 新增
  rmSync(join(dir, 'build', 'proj.eprj3')); // 删除
  store.commit('v2');

  const d = store.diff(1, 2);
  assert.deepEqual(d.added, ['added.txt']);
  assert.deepEqual(d.changed, ['spec.json']);
  assert.deepEqual(d.removed, ['build/proj.eprj3']);
  rmSync(dir, { recursive: true, force: true });
});

test('内容去重：相同内容只存一份对象', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  store.commit('v1');
  const size1 = store.size();
  // 只改一个文件，另一个不变
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: 3 }), 'utf-8');
  store.commit('v2');
  const size2 = store.size();
  // 新增的只有 spec.json 的新内容（+1 个对象），未变的 build/proj.eprj3 不重复存
  assert.equal(size2.objects, size1.objects + 1);
  rmSync(dir, { recursive: true, force: true });
});

test('忽略自身存储目录与 node_modules', () => {
  const dir = makeProject();
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'dep', 'utf-8');
  const store = new SnapshotStore(dir);
  const meta = store.commit('v1')!;
  assert.equal(meta.files['node_modules/x/index.js'], undefined);
  assert.equal(meta.files['.wish/snapshots/0001.json'], undefined);
  rmSync(dir, { recursive: true, force: true });
});

test('gc：只保留最近 N 个快照并回收孤立对象', () => {
  const dir = makeProject();
  const store = new SnapshotStore(dir);
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ v: i }), 'utf-8');
    store.commit(`v${i}`);
  }
  assert.equal(store.list().length, 5);
  const before = store.size().objects;
  const r = store.gc(2);
  assert.equal(r.removedSnapshots, 3);
  assert.equal(store.list().length, 2);
  assert.ok(r.removedObjects > 0);
  assert.ok(store.size().objects < before);
  // 保留的快照仍可回滚
  const last = store.list().at(-1)!.rev;
  assert.doesNotThrow(() => store.restore(last));
  rmSync(dir, { recursive: true, force: true });
});
