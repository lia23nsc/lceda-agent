import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session } from '../src/agent/session.ts';
import { Pipeline, AgentLoop } from '../src/agent/loop.ts';
import { createRegistry } from '../src/tools/index.ts';
import { McpServer } from '../src/mcp/server.ts';
import { ScriptedLlmProvider, NoLlmProvider } from '../src/agent/types.ts';
import { select, pruneHard, paretoFrontier, type PartCandidate } from '../src/kernel/selection/index.ts';

function tmpProject(): string {
  return mkdtempSync(join(tmpdir(), 'wish-test-'));
}

function part(over: Partial<PartCandidate> = {}): PartCandidate {
  return {
    lcsc: 'C8734',
    mpn: 'STM32F103C8T6',
    package: 'LQFP-48',
    partClass: 'Extended',
    unitPrice: 2.4,
    currency: 'CNY',
    stock: 10000,
    margin: 0.4,
    supplyRisk: 0.1,
    areaMm2: 49,
    powerMw: 42,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 工具注册表
// ---------------------------------------------------------------------------

test('工具清单完整且有实现状态', () => {
  const reg = createRegistry();
  const names = reg.list().map((t) => t.name);
  const EDA_TOOLS = ['eda_search', 'eda_project', 'eda_place', 'eda_wiring', 'eda_inspect', 'eda_snapshot', 'eda_check', 'eda_fab', 'eda_pcb_sync', 'eda_pcb_layout', 'eda_pcb_status', 'eda_remove', 'eda_replace', 'eda_review', 'eda_pcb_route', 'eda_pcb_outline', 'eda_pcb_pour', 'eda_pcb_silkscreen', 'eda_find_substitute', 'eda_pcb_fix_pads', 'eda_check_footprint', 'eda_pcb_rules'];
  assert.equal(names.length, 12 + EDA_TOOLS.length, `应为 12 个原有 + ${EDA_TOOLS.length} 个 EDA 工具`);
  for (const n of EDA_TOOLS) assert.ok(names.includes(n), `缺少 EDA 工具 ${n}`);
  for (const n of [
    'wish_spec_new',
    'wish_spec_validate',
    'wish_select',
    'wish_spec_validate',
    'wish_gen_schematic',
    'wish_gen_pcb',
    'wish_verify',
    'wish_change',
    'wish_apply_change',
    'wish_absorb',
    'wish_export',
    'wish_render',
  ]) {
    assert.ok(names.includes(n), `缺少工具 ${n}`);
  }
});

test('未实现的工具返回明确错误码，不返回假数据', async () => {
  const reg = createRegistry();
  const dir = tmpProject();
  const session = Session.create(dir);
  const r = await reg.call('wish_render', {}, session.context());
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.error.code, 'TOOL_NOT_IMPLEMENTED');
  rmSync(dir, { recursive: true, force: true });
});

test('未知工具返回 TOOL_NOT_FOUND', async () => {
  const reg = createRegistry();
  const dir = tmpProject();
  const session = Session.create(dir);
  const r = await reg.call('wish_nope', {}, session.context());
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.error.code, 'TOOL_NOT_FOUND');
  rmSync(dir, { recursive: true, force: true });
});

test('入参校验：缺必填参数被拦下', async () => {
  const reg = createRegistry();
  const dir = tmpProject();
  const session = Session.create(dir);
  const r = await reg.call('wish_spec_validate', {}, session.context());
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.error.code, 'INVALID_INPUT');
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 端到端流水线
// ---------------------------------------------------------------------------

test('确定性流水线：生成 → 校验 → 导出，产出可校验工程与 MANIFEST', async () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  const pipeline = new Pipeline(createRegistry(), session);
  const result = await pipeline.run([
    { tool: 'wish_gen_schematic' },
    { tool: 'wish_verify' },
    { tool: 'wish_export' },
  ]);
  assert.equal(result.ok, true, result.summary);
  assert.ok(result.artifacts.includes('proj.eprj3'), '应产出 eprj3');
  assert.ok(result.artifacts.some((a) => a.endsWith('.epro2')), '应同时产出 epro2 归档');
  // rev1 = gen:原理图，rev2 = export —— 每步都自动留一个可回滚的版本
  assert.equal(session.currentRev, 2);
  assert.ok(session.state.artifacts.length >= 2, '应包含 eprj3 与 epro2 两个产物');
  assert.match(session.state.artifacts[0]!.sha256, /^[0-9a-f]{64}$/);
  assert.ok(session.listSnapshots().length >= 2, '应自动产生快照');
  rmSync(dir, { recursive: true, force: true });
});

test('流水线遇失败即停，不产出半成品', async () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  const pipeline = new Pipeline(createRegistry(), session);
  const result = await pipeline.run([{ tool: 'wish_verify' }, { tool: 'wish_export' }]);
  // 没有先生成，verify 会因找不到 proj.eprj3 抛错 → 停在第一步
  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 'wish_verify');
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// AgentLoop
// ---------------------------------------------------------------------------

test('AgentLoop：脚本化 provider 能驱动工具直到结束', async () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  const provider = new ScriptedLlmProvider([
    { name: 'wish_gen_schematic', input: {} },
    { name: 'wish_verify', input: {} },
    null,
  ]);
  const loop = new AgentLoop(createRegistry(), provider, session);
  const result = await loop.run('生成并校验');
  assert.equal(result.ok, true);
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0]!.tool, 'wish_gen_schematic');
  rmSync(dir, { recursive: true, force: true });
});

test('AgentLoop：连续失败达阈值后中止', async () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  const provider = new ScriptedLlmProvider([
    { name: 'wish_render', input: {} },
    { name: 'wish_render', input: {} },
    { name: 'wish_render', input: {} },
    { name: 'wish_render', input: {} },
  ]);
  const loop = new AgentLoop(createRegistry(), provider, session, { maxConsecutiveFailures: 3 });
  const result = await loop.run('反复调用未实现工具');
  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 'wish_render');
  rmSync(dir, { recursive: true, force: true });
});

test('NoLlmProvider：没有模型时明确报错，不静默降级', async () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  const loop = new AgentLoop(createRegistry(), new NoLlmProvider(), session);
  const result = await loop.run('随便');
  assert.equal(result.ok, false);
  assert.equal(result.failedAt, 'llm');
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

test('MCP：initialize / tools/list / tools/call 正常', async () => {
  const dir = tmpProject();
  const server = new McpServer({ projectDir: dir, log: () => {} });

  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal((init!.result as { serverInfo: { name: string } }).serverInfo.name, 'wish');

  const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = (list!.result as { tools: unknown[] }).tools;
  assert.equal(tools.length, 34); // 12 wish_* + 22 eda_*

  await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wish_gen_schematic', arguments: {} } });
  const verify = await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'wish_verify', arguments: {} },
  });
  const payload = JSON.parse((verify!.result as { content: Array<{ text: string }> }).content[0]!.text);
  assert.equal(payload.ok, true);

  const bad = await server.handle({ jsonrpc: '2.0', id: 5, method: 'nope' });
  assert.ok(bad!.error);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 选型引擎
// ---------------------------------------------------------------------------

test('剪枝：超预算 / 库存不足 / 停产 都被淘汰且给理由', () => {
  const parts = [
    part({ lcsc: 'C1', unitPrice: 10 }),
    part({ lcsc: 'C2', stock: 1 }),
    part({ lcsc: 'C3', lifecycle: 'EOL' }),
    part({ lcsc: 'C4' }),
  ];
  const { kept, rejected } = pruneHard(parts, { qty: 100, budgetUnit: 5, minStock: 100 });
  assert.deepEqual(kept.map((p) => p.lcsc), ['C4']);
  assert.equal(rejected.length, 3);
  assert.ok(rejected.every((r) => r.stage === 'hard' && r.detail.length > 0));
});

test('帕累托：被支配的点不进前沿', () => {
  const parts = [
    part({ lcsc: 'A', unitPrice: 1, margin: 0.2 }),
    part({ lcsc: 'B', unitPrice: 2, margin: 0.2 }), // 更贵且不更好 → 被 A 支配
    part({ lcsc: 'C', unitPrice: 2, margin: 0.8 }), // 更贵但更好 → 在前沿
  ];
  const { frontier, dominated } = paretoFrontier(parts);
  assert.deepEqual(frontier.map((s) => s.part.lcsc).sort(), ['A', 'C']);
  assert.deepEqual(dominated.map((p) => p.lcsc), ['B']);
});

test('选型：输出三档与权衡话术，不全被淘汰', () => {
  const parts = [
    part({ lcsc: 'C1', unitPrice: 1.1, margin: 0.12 }),
    part({ lcsc: 'C2', unitPrice: 2.4, margin: 0.38, stock: 10693 }),
    part({ lcsc: 'C3', unitPrice: 5.6, margin: 0.71 }),
  ];
  const r = select('mcu', parts, { qty: 100 });
  assert.ok(r.tiers);
  assert.equal(r.tiers!.省钱.lcsc, 'C1');
  assert.equal(r.tiers!.性能.lcsc, 'C3');
  assert.ok(r.tradeoff.length > 0);
});

test('选型：兼容性冲突被拦下并说明原因', () => {
  const parts = [part({ lcsc: 'C9', package: 'SOT-23-5', pinoutFingerprint: 'fp-b' })];
  const r = select('ldo', parts, {
    qty: 10,
    compat: { usedPinoutFingerprints: { 'SOT-23-5': 'fp-a' } },
  });
  assert.equal(r.tiers, null);
  assert.ok(r.rejected.some((x) => x.rule === 'PINOUT_FINGERPRINT'));
});

test('选型：空候选给出明确诊断', () => {
  const r = select('mcu', [], { qty: 1 });
  assert.equal(r.tiers, null);
  assert.equal(r.diagnostics[0]!.code, 'SELECT_NO_CANDIDATE');
});

// ---------------------------------------------------------------------------
// 锁定约束
// ---------------------------------------------------------------------------

test('会话：hard lock 被触碰时拒绝', () => {
  const dir = tmpProject();
  const session = Session.create(dir);
  session.addLock({ id: 'L1', text: '板框不可动', strength: 'hard', source: 'user' });
  assert.throws(() => session.assertNoHardLockTouched(['L1']), /触碰了 hard 锁定约束/);
  // soft lock 不拦
  session.addLock({ id: 'L2', text: 'U1 优先顶层', strength: 'soft', source: 'user' });
  assert.doesNotThrow(() => session.assertNoHardLockTouched(['L2']));
  rmSync(dir, { recursive: true, force: true });
});
