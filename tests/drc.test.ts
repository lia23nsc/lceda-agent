import assert from 'node:assert/strict';
import test from 'node:test';
import { runDrcOnGeometry } from '../src/kernel/checker/drc.ts';

// ---------------------------------------------------------------------------
// 过孔（双面板）
// ---------------------------------------------------------------------------

test('过孔：压在异网络焊盘上报短路', () => {
  const geom = {
    pads: [
      { num: 'U1.1', netName: 'VBUS_5V', layerId: 1, x: 100, y: 100, w: 24, h: 40, shape: 'RECT' as const },
    ],
    lines: [],
    board: null,
    layerCount: 2,
    // 过孔就在焊盘正上方，孔属于 GND
    vias: [{ netName: 'GND', x: 100, y: 100, diameter: 24, hole: 12, layerId: 1 }],
  };
  const r = runDrcOnGeometry(geom);
  const hits = r.diagnostics.filter((d) => d.code === 'DRC_VIA_PAD');
  assert.equal(hits.length, 1, `应报 1 个过孔压焊盘，实际 ${hits.length}`);
  assert.equal(hits[0]!.severity, 'error');
});

test('过孔：同网络焊盘上打孔是正常连接，不算问题', () => {
  const geom = {
    pads: [
      { num: 'U1.2', netName: 'GND', layerId: 1, x: 100, y: 100, w: 24, h: 40, shape: 'RECT' as const },
    ],
    lines: [],
    board: null,
    layerCount: 2,
    vias: [{ netName: 'GND', x: 100, y: 100, diameter: 24, hole: 12, layerId: 1 }],
  };
  const r = runDrcOnGeometry(geom);
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_VIA_PAD').length, 0);
});

test('过孔：异网络过孔交叠要报', () => {
  const geom = {
    pads: [],
    lines: [],
    board: null,
    layerCount: 2,
    vias: [
      { netName: 'GND', x: 100, y: 100, diameter: 24, hole: 12, layerId: 1 },
      { netName: 'VBUS_5V', x: 105, y: 100, diameter: 24, hole: 12, layerId: 1 },
    ],
  };
  const r = runDrcOnGeometry(geom);
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_VIA_VIA').length, 1);
});

test('过孔：同网络过孔交叠不报', () => {
  const geom = {
    pads: [],
    lines: [],
    board: null,
    layerCount: 2,
    vias: [
      { netName: 'GND', x: 100, y: 100, diameter: 24, hole: 12, layerId: 1 },
      { netName: 'GND', x: 105, y: 100, diameter: 24, hole: 12, layerId: 1 },
    ],
  };
  const r = runDrcOnGeometry(geom);
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_VIA_VIA').length, 0);
});

// ---------------------------------------------------------------------------
// 同封装焊盘重叠（实测踩过的坑：某 SOT-23-5 封装焊盘 39.4mil > pitch 37.4mil）
// ---------------------------------------------------------------------------

test('同一封装内焊盘物理重叠 → 必须报（不能因为「同封装」就豁免）', () => {
  const geom = {
    pads: [
      // 同一个器件 U1 的两个相邻引脚，中心距 37.4mil，
      // 但焊盘高 39.4mil → 上下边缘重叠 2mil
      { num: 'U1.1', netName: 'VBUS_5V', layerId: 1, x: 100, y: 100, w: 23.6, h: 39.4, shape: 'RECT' as const },
      { num: 'U1.2', netName: 'GND', layerId: 1, x: 100, y: 62.6, w: 23.6, h: 39.4, shape: 'RECT' as const },
    ],
    lines: [],
    board: null,
    layerCount: 1,
  };
  const r = runDrcOnGeometry(geom);
  const hits = r.diagnostics.filter((d) => d.code === 'DRC_PAD_OVERLAP');
  assert.equal(hits.length, 1, `应报 1 个焊盘重叠，实际 ${hits.length}`);
  assert.equal(hits[0]!.severity, 'error');
  assert.match(hits[0]!.message, /物理重叠/);
});

test('同一封装内焊盘只是靠近但不重叠 → 不报（本来就该密）', () => {
  const geom = {
    pads: [
      { num: 'U1.1', netName: 'VBUS_5V', layerId: 1, x: 100, y: 100, w: 20, h: 25, shape: 'RECT' as const },
      { num: 'U1.2', netName: 'GND', layerId: 1, x: 100, y: 62.6, w: 20, h: 25, shape: 'RECT' as const },
    ],
    lines: [],
    board: null,
    layerCount: 1,
  };
  const r = runDrcOnGeometry(geom);
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_PAD_OVERLAP').length, 0);
  // 同封装内部不查 clearance，所以也不该报 DRC_CLEARANCE
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length, 0);
});

test('不同封装焊盘离太近 → 报 DRC_CLEARANCE', () => {
  const geom = {
    pads: [
      { num: 'U1.1', netName: 'A', layerId: 1, x: 100, y: 100, w: 20, h: 20, shape: 'RECT' as const },
      { num: 'C1.1', netName: 'B', layerId: 1, x: 121, y: 100, w: 20, h: 20, shape: 'RECT' as const },
    ],
    lines: [],
    board: null,
    layerCount: 1,
  };
  const r = runDrcOnGeometry(geom);
  assert.equal(r.diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length, 1);
});
