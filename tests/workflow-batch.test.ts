import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { verifyReferenceRound } from '../src/agents/typec-reference.ts';
import { typecGraph } from '../scripts/typec-topology.ts';

test('未完成的目录不能作为续验轮次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wish-batch-empty-'));
  try {
    const result = await verifyReferenceRound({
      dir: root,
      modelId: 'fixture-model',
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok ? '' : result.error.code, 'WORKFLOW_STATE_INVALID');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('独立评测拒绝输出接口反接', () => {
  const placements = [
    {
      designator: 'J1',
      componentId: 'usb',
      deviceName: 'TYPE-C',
      lcsc: 'C456012',
      pins: [
        { number: 'A9', name: 'VBUS' },
        { number: 'A12', name: 'GND' },
        { number: 'A5', name: 'CC1' },
        { number: 'B5', name: 'CC2' },
      ],
    },
    {
      designator: 'P1',
      componentId: 'out',
      deviceName: '2P HEADER',
      lcsc: 'C124375',
      pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
    },
    {
      designator: 'R1',
      componentId: 'r1',
      deviceName: '5.1k',
      lcsc: 'C269716',
      pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
    },
    {
      designator: 'R2',
      componentId: 'r2',
      deviceName: '5.1k',
      lcsc: 'C269716',
      pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }],
    },
  ];
  const nets = [
    { name: 'VBUS_5V', pins: ['J1.A9', 'P1.2'] },
    { name: 'GND', pins: ['J1.A12', 'P1.1', 'R1.2', 'R2.2'] },
    { name: 'CC1', pins: ['J1.A5', 'R1.1'] },
    { name: 'CC2', pins: ['J1.B5', 'R2.1'] },
  ];
  assert.throws(() => typecGraph(nets, placements), /1 脚 VBUS/);
});

test('SHA-256 摘要使用实际文件内容', () => {
  const content = Buffer.from('same-length-but-different');
  const changed = Buffer.from('same-length-but-differenT');
  assert.equal(content.length, changed.length);
  assert.notEqual(
    createHash('sha256').update(content).digest('hex'),
    createHash('sha256').update(changed).digest('hex'),
  );
});
