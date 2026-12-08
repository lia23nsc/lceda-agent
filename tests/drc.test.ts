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
