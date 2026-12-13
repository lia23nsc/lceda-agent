import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { verifyFabFiles, type FabBundle } from '../src/agent/delivery.ts';

function setupFiles(root: string): FabBundle {
  mkdirSync(join(root, 'build', 'fab'), { recursive: true });
  const files = [
    ['gerber', 'board.zip', Buffer.from('gerber')],
    ['bom', 'bom.xlsx', Buffer.from('bom')],
    ['pickplace', 'pick-and-place.csv', Buffer.from('pnp')],
  ] as const;
  return {
    gate: { ok: true },
    files: files.map(([kind, name, content]) => {
      const path = join('build', 'fab', name);
      writeFileSync(join(root, path), content);
      return { kind, path, bytes: content.length };
    }),
  };
}

test('三份真实文件首次复核生成小写 SHA-256', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wish-files-'));
  try {
    const result = await verifyFabFiles(root, setupFiles(root));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value.map((file) => file.kind).sort(), ['bom', 'gerber', 'pickplace']);
    assert.ok(result.value.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('缺失、字节不符、重复路径、目录冒充和非 build/fab 路径都拒绝', async () => {
  for (const scenario of ['missing', 'bytes', 'duplicate', 'directory', 'escape', 'outside-fab'] as const) {
    const root = mkdtempSync(join(tmpdir(), 'wish-files-invalid-'));
    try {
      const bundle = setupFiles(root);
      if (scenario === 'missing') rmSync(join(root, bundle.files[0]!.path));
      if (scenario === 'bytes') bundle.files[0]!.bytes += 1;
      if (scenario === 'duplicate') bundle.files[1]!.path = bundle.files[0]!.path;
      if (scenario === 'directory') {
        rmSync(join(root, bundle.files[0]!.path));
        mkdirSync(join(root, bundle.files[0]!.path));
      }
      if (scenario === 'escape') bundle.files[0]!.path = '../outside.zip';
      if (scenario === 'outside-fab') {
        const outside = join(root, 'outside.zip');
        writeFileSync(outside, Buffer.alloc(bundle.files[0]!.bytes, 'x'));
        bundle.files[0]!.path = 'outside.zip';
      }
      const result = await verifyFabFiles(root, bundle);
      assert.equal(result.ok, false, scenario);
      assert.equal(result.ok ? '' : result.error.code, 'FAB_FILES_INVALID');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('同长度改一字节后 SHA-256 会变化，续验不能沿用旧结论', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wish-files-change-'));
  try {
    const bundle = setupFiles(root);
    const first = await verifyFabFiles(root, bundle);
    assert.equal(first.ok, true);
    const path = join(root, bundle.files[0]!.path);
    writeFileSync(path, Buffer.from('GERBER'));
    const second = await verifyFabFiles(root, bundle);
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.notEqual(first.value[0]!.sha256, second.value[0]!.sha256);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('符号链接不能冒充制造文件', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wish-files-link-'));
  try {
    const bundle = setupFiles(root);
    const path = join(root, bundle.files[0]!.path);
    const target = join(root, 'build', 'fab', 'target.zip');
    writeFileSync(target, Buffer.alloc(bundle.files[0]!.bytes, 'x'));
    rmSync(path);
    try {
      symlinkSync(target, path, 'file');
    } catch {
      t.skip('当前系统或权限不允许创建符号链接');
      return;
    }
    const result = await verifyFabFiles(root, bundle);
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error.message, /符号链接/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
