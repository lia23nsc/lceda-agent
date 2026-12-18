import { test } from 'node:test';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { runDrc, DEFAULT_DRC } from '../src/kernel/checker/drc.ts';
import {
  runDfm,
  parseDfmYaml,
  loadDfmTable,
  contextFromPcb,
} from '../src/kernel/checker/dfm.ts';
import { extractGeometry, mm2mil, mil2mm } from '../src/kernel/checker/geometry.ts';

const CLIENT = '1f0f511a4641034c';

function doc(uuid: string, docType: string, atoms: string[]): string {
  return [
    `{"type":"DOCHEAD","ticket":1}||{"docType":"${docType}","client":"${CLIENT}","uuid":"${uuid}","updateTime":1,"version":"1"}|`,
    ...atoms,
  ].join('\n');
}
function atom(type: string, id: string, payload: unknown): string {
  return `{"type":"${type}","id":"${id}","ticket":2}||${JSON.stringify(payload)}|`;
}

function pad(num: string, xMm: number, yMm: number, wMm = 1, hMm = 1.4, net = ''): string {
  return atom('PAD', `p${num}`, {
    groupId: '0', netName: net, layerId: 1, num,
    centerX: mm2mil(xMm), centerY: mm2mil(yMm), padAngle: 0,
    hole: { holeType: 'ROUND', width: 0, height: 0 },
    defaultPad: { padType: 'RECT', width: mm2mil(wMm), height: mm2mil(hMm) },
    specialPad: [], padOffsetX: 0, padOffsetY: 0, relativeAngle: 0, plated: false, padType: 'NORMAL',
    topSolderExpansion: null, bottomSolderExpansion: null, topPasteExpansion: null, bottomPasteExpansion: null,
    connectMode: null, spokeSpace: null, spokeWidth: null, spokeAngle: null, padLen: 0, locked: false, zIndex: 1,
  });
}

function board(wMm: number, hMm: number): string {
  const w = mm2mil(wMm);
  const h = mm2mil(hMm);
  return atom('BOARD', 'b1', { path: [['L', 0, 0], ['L', w, 0], ['L', w, h], ['L', 0, h], ['L', 0, 0]] });
}

function layer(code: number, type: string, name: string): string {
  return `{"type":"LAYER","id":${JSON.stringify(JSON.stringify(['LAYER', code]))},"ticket":2}||${JSON.stringify({
    layerType: type, layerName: name, use: true, show: true, locked: false,
    activeColor: '', activateTransparency: 0, inactiveColor: '', inactiveTransparency: 0.5,
  })}|`;
}

function pcb(atoms: string[]): string {
  return doc('bcd0000000000001', 'PCB', [
    atom('META', 'META', { board: 'bed0000000000001', parent: '', title: 'T', source: '', zIndex: 0 }),
    layer(1, 'TOP', 'TopLayer'),
    layer(2, 'BOTTOM', 'BottomLayer'),
    ...atoms,
  ]);
}

// ---------------------------------------------------------------------------
// 几何
// ---------------------------------------------------------------------------

test('几何提取：焊盘、板框、层数', () => {
  const g = extractGeometry(pcb([board(40, 30), pad('U1.1', 10, 10)]));
  assert.equal(g.pads.length, 1);
  assert.ok(g.board);
  assert.equal(Math.round(mil2mm(g.board!.bbox.w)), 40);
  assert.equal(g.layerCount, 2);
});

test('单位换算往返无损', () => {
  assert.equal(Math.round(mil2mm(mm2mil(12.7)) * 1000) / 1000, 12.7);
});

// ---------------------------------------------------------------------------
// DRC
// ---------------------------------------------------------------------------

test('DRC：同封装内部焊盘靠近 → 不报（否则每个 0.5mm pitch 器件都会爆红）', () => {
  const text = pcb([board(40, 30), pad('U1.1', 10, 10), pad('U1.2', 10.5, 10)]);
  const { diagnostics } = runDrc(text);
  assert.equal(diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length, 0);
});

test('DRC：不同元件焊盘过近 → DRC_CLEARANCE', () => {
  // 焊盘 1×1.4mm，中心距 1.05mm → 矩形边到边 = 1.05 − (1+1)/2 = 0.05mm < 0.15mm
  const text = pcb([board(40, 30), pad('U1.1', 10, 10), pad('R1.1', 11.05, 10)]);
  const { diagnostics } = runDrc(text);
  const hit = diagnostics.find((d) => d.code === 'DRC_CLEARANCE');
  assert.ok(hit, '应报间距违规');
  assert.equal(hit!.severity, 'error');
  assert.ok((hit!.evidence as { actualMm: number }).actualMm < DEFAULT_DRC.minClearanceMm);
});

test('DRC：矩形焊盘按 AABB 算距离，不用外接圆（圆近似会误报）', () => {
  // 中心距 1.2mm、焊盘 1×1.4mm → AABB 边距 0.2mm（合规）
  // 但外接圆半径 0.86mm×2 = 1.72 > 1.2，用圆近似会算成 0 并误报
  const text = pcb([board(40, 30), pad('U1.1', 10, 10), pad('R1.1', 11.2, 10)]);
  const { diagnostics } = runDrc(text);
  assert.equal(
    diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length,
    0,
    '矩形边距 0.2mm 合规，不应报 DRC_CLEARANCE',
  );
});

test('DRC：同网络焊盘靠近 → 不报', () => {
  const text = pcb([board(40, 30), pad('U1.1', 10, 10, 1, 1.4, 'GND'), pad('R1.1', 11.2, 10, 1, 1.4, 'GND')]);
  const { diagnostics } = runDrc(text);
  assert.equal(diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length, 0);
});

test('DRC：焊盘贴板边 → DRC_BOARD_EDGE', () => {
  const text = pcb([board(40, 30), pad('U1.1', 0.5, 15)]);
  const { diagnostics } = runDrc(text);
  assert.ok(diagnostics.some((d) => d.code === 'DRC_BOARD_EDGE'));
});

test('DRC：焊盘超板框 → error 级', () => {
  const text = pcb([board(40, 30), pad('U1.1', -2, 15)]);
  const { diagnostics } = runDrc(text);
  const hit = diagnostics.find((d) => d.code === 'DRC_BOARD_EDGE');
  assert.equal(hit?.severity, 'error');
  assert.match(hit!.message, /超出板框/);
});

test('DRC：规则可覆盖（收紧间距后原本合规的会报错）', () => {
  // 中心距 3mm、焊盘 1×1.4mm → AABB 边距 2mm，默认 0.15mm 阈值下合规
  const text = pcb([board(40, 30), pad('U1.1', 10, 10), pad('R1.1', 13, 10)]);
  assert.equal(runDrc(text).diagnostics.filter((d) => d.code === 'DRC_CLEARANCE').length, 0);
  // 收紧到 2.5mm 后 2mm 边距就不够了
  const strict = runDrc(text, { minClearanceMm: 2.5 });
  assert.ok(strict.diagnostics.some((d) => d.code === 'DRC_CLEARANCE'));
});

// ---------------------------------------------------------------------------
// DFM
// ---------------------------------------------------------------------------

const SAMPLE_YAML = `# 测试规则表
site: cn
name: "测试站"
rules:
  - id: layerCount
    label: 层数
    value: {"min":1,"max":64}
    unit: layers
    confidence: parsed
    sourceRow: "层数"
  - id: minDimension
    label: 最小板尺寸
    value: {"w":3,"h":3}
    unit: mm
    confidence: parsed
    sourceRow: "最小尺寸"
  - id: boardThickness
    label: 板厚
    value: {"min":0.4,"max":4.8}
    unit: mm
    confidence: needsReview
    sourceRow: "板厚"
`;

test('DFM：解析规则表（含 needsReview 标记）', () => {
  const t = parseDfmYaml(SAMPLE_YAML);
  assert.equal(t.site, 'cn');
  assert.equal(t.name, '测试站');
  assert.equal(t.rules.length, 3);
  assert.equal(t.rules.find((r) => r.id === 'boardThickness')!.confidence, 'needsReview');
  assert.deepEqual(t.rules.find((r) => r.id === 'layerCount')!.value, { min: 1, max: 64 });
});

test('DFM：板尺寸过小 → DFM_BOARD_TOO_SMALL', () => {
  const table = parseDfmYaml(SAMPLE_YAML);
  const { diagnostics } = runDfm({ boardWMm: 2, boardHMm: 2, layerCount: 2 }, table);
  assert.ok(diagnostics.some((d) => d.code === 'DFM_BOARD_TOO_SMALL'));
});

test('DFM：层数超限 → DFM_LAYER_COUNT', () => {
  const table = parseDfmYaml(SAMPLE_YAML);
  const { diagnostics } = runDfm({ boardWMm: 40, boardHMm: 30, layerCount: 99 }, table);
  assert.ok(diagnostics.some((d) => d.code === 'DFM_LAYER_COUNT'));
});

test('DFM：合规板子无 error', () => {
  const table = parseDfmYaml(SAMPLE_YAML);
  const { diagnostics, checked } = runDfm({ boardWMm: 40, boardHMm: 30, layerCount: 2 }, table);
  assert.equal(diagnostics.filter((d) => d.severity === 'error').length, 0);
  assert.ok(checked.includes('layerCount'));
  assert.ok(checked.includes('minDimension'));
});

test('DFM：needsReview 的规则不参与判定，只列为跳过', () => {
  const table = parseDfmYaml(SAMPLE_YAML);
  const { skipped } = runDfm({ boardWMm: 40, boardHMm: 30, layerCount: 2, minTraceWidthMm: 0.05 }, table);
  assert.ok(skipped.some((s) => s.includes('boardThickness')));
});

test('DFM：合成双站规则表可加载且站点正确', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-dfm-'));
  t.after(() => rmdirSync(dir));
  const files = ['cn', 'global'].map(site => join(dir, 'dfm-jlc-'+site+'.yaml'));
  writeFileSync(files[0]!, SAMPLE_YAML);
  writeFileSync(files[1]!, SAMPLE_YAML.replace('site: cn','site: global').replace('"max":64','"max":8'));
  const cn = loadDfmTable('cn',dir);
  const global = loadDfmTable('global',dir);
  for(const file of files) unlinkSync(file);
  assert.ok(cn, '应能加载中国站规则表');
  assert.ok(global, '应能加载海外站规则表');
  assert.equal(cn!.site, 'cn');
  assert.equal(global!.site, 'global');
  // 两站口径不同：层数上限必须能区分
  const cnLayers = cn!.rules.find((r) => r.id === 'layerCount')?.value as { max: number };
  const glLayers = global!.rules.find((r) => r.id === 'layerCount')?.value as { max: number };
  assert.notEqual(cnLayers.max, glLayers.max, '中国站与海外站层数上限应不同（这是分表的理由）');
});

test('DFM：从 PCB 文本推导上下文', () => {
  const text = pcb([board(40, 30), pad('U1.1', 10, 10)]);
  const ctx = contextFromPcb(text);
  assert.equal(Math.round(ctx.boardWMm!), 40);
  assert.equal(ctx.layerCount, 2);
});
