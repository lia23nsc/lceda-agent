import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeGate, GATE_COLLECT_JS } from '../src/lceda/fab-gate.ts';

/**
 * 制造闸门。
 *
 * 背景：eda_fab 以前没有任何检查。一块「9 个未连接 + 网表不一致」的板子，
 * Agent 可以直接导出 Gerber 交付。闸门放在代码里，不靠提示词。
 */

const pass = { pcbFound: true, drcAvailable: true, drcPassed: true, violations: [], ratlines: 0 };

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

test('飞线数读不到（null）不当作 0，也不误报', () => {
  // null 表示「不知道」，DRC 已通过的情况下不应凭空报飞线问题；
  // 但也不能宣称「0 飞线」——结论交给 summary 的措辞。
  const r = judgeGate({ ...pass, ratlines: null });
  assert.equal(r.issues.length, 0);
  assert.doesNotMatch(r.summary, /0 飞线/);
});

test('没有 PCB → 拒绝', () => {
  const r = judgeGate({ pcbFound: false, drcAvailable: false, drcPassed: null, violations: [], ratlines: null });
  assert.equal(r.ok, false);
  assert.equal(r.issues[0]!.code, 'NO_PCB');
});

test('多个问题同时存在时全部列出', () => {
  const r = judgeGate({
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
