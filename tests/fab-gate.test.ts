import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeGate, GATE_COLLECT_JS } from '../src/lceda/fab-gate.ts';

/**
 * 制造闸门。
 *
 * 背景：eda_fab 以前没有任何检查。一块「9 个未连接 + 网表不一致」的板子，
 * Agent 可以直接导出 Gerber 交付。闸门放在代码里，不靠提示词。
 */

const good = [{ name: 'VIN', pins: ['J1.1', 'U1.1'] }, { name: 'GND', pins: ['J1.2', 'U1.2'] }];
const layers = {count:2,layers:[1,2].map(id=>({type:'SIGNAL',id,layerStatus:1}))};
const pass = { layers, declaredNets: good, schematicNets: good, pcbNets: good, pcbFound: true, drcAvailable: true, drcPassed: true, violations: [], ratlines: 0 };

test('官方 DRC 和飞线通过也不能用双层制造证据验收未知层或多层板',()=>{
  for (const layers of [undefined,{count:2},{count:4,layers:[1,2,15,16].map(id=>({type:'SIGNAL',id,layerStatus:1}))}]) {
    const result = judgeGate({...pass,layers});
    assert.equal(result.ok,false);
    assert.ok(result.issues.some(i=>i.code==='PCB_LAYERS_BLOCKED'));
  }
});

test('全部通过才放行', () => {
  const r = judgeGate(pass);
  assert.equal(r.ok, true);
  assert.equal(r.issues.length, 0);
  assert.match(r.summary, /通过/);
});

test('官方 DRC 未通过 → 拒绝，并按类型计数', () => {
  const r = judgeGate({
    ...pass,
    drcPassed: false,
    violations: [
      { errorType: 'No Connection', obj1Type: 'SMD Pad' },
      { errorType: 'No Connection', obj1Type: 'SMD Pad' },
      { errorType: 'Netlist Error', obj1Type: 'Schematic Netlist' },
    ],
  });
  assert.equal(r.ok, false);
  const drc = r.issues.find((i) => i.code === 'DRC_FAILED');
  assert.ok(drc, '应有 DRC_FAILED');
  assert.match(drc!.message, /3 条/);
  assert.deepEqual(drc!.byType, { 'No Connection': 2, 'Netlist Error': 1 });
});

test('官方 DRC 不可用 → 拒绝，而不是放行', () => {
  // 这是本模块最重要的一条：检查不了 ≠ 没问题。
  // 以前自研 DRC 在这里兜底，结论比官方松，Agent 就信了。
  for (const raw of [
    { ...pass, drcAvailable: false, drcPassed: null },
    { ...pass, drcPassed: null },
  ]) {
    const r = judgeGate(raw);
    assert.equal(r.ok, false, 'DRC 不可用时必须拒绝');
    assert.ok(r.issues.some((i) => i.code === 'DRC_UNAVAILABLE'));
  }
});

test('还有飞线 → 拒绝，并列出涉及的网络', () => {
  const r = judgeGate({ ...pass, ratlines: 4, ratlineNets: ['CC1', 'CC2', 'VBUS'] });
  assert.equal(r.ok, false);
  const rl = r.issues.find((i) => i.code === 'RATLINES');
  assert.ok(rl);
  assert.match(rl!.message, /4 条飞线/);
  assert.match(rl!.message, /CC1/);
});

test('飞线不可读时拒绝导出', () => {
  const result = judgeGate({ ...pass, ratlines: null });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0]?.code, 'RATLINES_UNAVAILABLE');
});

test('没有 PCB → 拒绝', () => {
  const r = judgeGate({ ...pass, pcbFound: false, drcAvailable: false, drcPassed: null, violations: [], ratlines: null });
  assert.equal(r.ok, false);
  assert.equal(r.issues[0]!.code, 'NO_PCB');
});

test('多个问题同时存在时全部列出', () => {
  const r = judgeGate({
    ...pass,
    pcbFound: true,
    drcAvailable: true,
    drcPassed: false,
    violations: [{ errorType: 'Safe Spacing' }],
    ratlines: 2,
  });
  const codes = r.issues.map((i) => i.code).sort();
  assert.deepEqual(codes, ['DRC_FAILED', 'RATLINES']);
});

test('每个问题都带可执行的修法', () => {
  const r = judgeGate({
    ...pass,
    pcbFound: true,
    drcAvailable: false,
    drcPassed: null,
    violations: [],
    ratlines: 3,
  });
  for (const i of r.issues) assert.ok(i.fixHint.length > 10, `${i.code} 缺修法`);
});

test('采集脚本是纯 JS：不含 TS 语法、不含反引号', () => {
  // 这段要在编辑器里跑。以前它内嵌在模板字符串里，
  // 反引号 / 反斜杠转义的 bug 反复出现；现在单独校验。
  assert.ok(GATE_COLLECT_JS.length > 100);
  assert.ok(!GATE_COLLECT_JS.includes('`'), '采集脚本里不能有反引号');
  assert.ok(!/\b(const|let)\s+\w+\s*:\s*[A-Za-z]/.test(GATE_COLLECT_JS), '不能有 TS 类型注解');
  assert.ok(!/\]!/.test(GATE_COLLECT_JS), '不能有非空断言');
});

test('DRC 通过但网络被合并时拒绝导出', () => {
  const result = judgeGate({
    ...pass,
    schematicNets: [{ name: 'GND', pins: good.flatMap(net => net.pins) }],
  });
  assert.equal(result.ok, false);
  assert.match(result.issues[0]?.message ?? '', /缺少网络 VIN/);
});

test('网名齐全但引脚错接时拒绝导出', () => {
  const result = judgeGate({
    ...pass,
    schematicNets: [{ name: 'VIN', pins: ['J1.1', 'U1.2'] }, { name: 'GND', pins: ['J1.2', 'U1.1'] }],
  });
  assert.equal(result.ok, false);
  assert.match(result.issues[0]?.message ?? '', /U1.1 应属 VIN/);
});

test('无法读取官方网表或缺少设计声明时拒绝导出', () => {
  for (const evidence of [{ schematicNets: null }, { declaredNets: [] }]) {
    const result = judgeGate({ ...pass, ...evidence });
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.code, 'NETLIST_UNAVAILABLE');
  }
});

test('其他网络重复占用已声明的引脚时拒绝导出', () => {
  const result = judgeGate({ ...pass, schematicNets: [...good, { name: '$1N572', pins: ['J1.1'] }] });
  assert.equal(result.ok, false);
});

test('原理图正确时仍检查 PCB 焊盘，拦截错接、悬空或不可读', () => {
  const wrong = [{ name: 'VIN', pins: ['J1.1'] }, { name: 'GND', pins: ['J1.2', 'U1.2', 'U1.1'] }];
  const missing = [...good, { name: '', pins: ['U1.1'] }];
  for (const pcbNets of [wrong, missing, null]) {
    const result = judgeGate({ ...pass, pcbNets });
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.code, pcbNets ? 'PCB_NETLIST_MISMATCH' : 'PCB_NETLIST_UNAVAILABLE');
  }
});
