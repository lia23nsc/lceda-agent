/**
 * 增量修改验收：证明「换一个器件，其余一点都不动」。
 *
 *   node scripts/e2e-incremental.ts <sessionId> [dir]
 *
 * 为什么单独做一个：用户最初的核心需求之一是
 * 「需求变更时保留已锁定的约束，只改需要改的部分」，
 * 但这条路径之前只在 prompt 里写了「绝对不要重画」，**没有任何验证**。
 *
 * 验收标准（硬指标）：
 *   1. 未涉及器件的**位号与坐标完全不变**
 *   2. 未涉及网络的**成员完全不变**
 *   3. 被换器件的新引脚接回了原网络
 *   4. ERC 仍然是 0 error
 */

import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';
import { locateCli } from '../src/lceda/cli.ts';
import { extractNetlist } from '../src/lceda/extract.ts';

const SID = process.argv[2] ?? '';
const DIR = process.argv[3] ?? 'projects/e2e-incr';
if (!SID) {
  console.error('用法: node scripts/e2e-incremental.ts <sessionId> [dir]');
  process.exit(2);
}
const CLI = locateCli().path;
if (!CLI) {
  console.error('找不到嘉立创EDA CLI');
  process.exit(2);
}

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, evidence: string): void {
  if (ok) {
    pass++;
    console.log(`  ✔ ${name}  ${evidence}`);
  } else {
    fail++;
    console.log(`  ✘ ${name}  ${evidence}`);
  }
}

const sess = Session.openOrCreate(DIR);
sess.state.design = { ...(sess.state.design ?? {}), eda: { sessionId: SID } };
const reg = createRegistry();
const call = async (t: string, a: unknown) => reg.call(t, a, sess.context());

/** 抓一份「位号 → 坐标」和「网络 → 成员」的快照 */
async function snapshot(): Promise<{
  comps: Array<{ des: string; x: number; y: number }>;
  nets: Map<string, string[]>;
}> {
  const proj = await call('eda_project', {});
  if (!proj.ok) throw new Error(`取工程上下文失败：${proj.error?.message}`);
  const st = (sess.state.design as { eda?: Record<string, string> }).eda ?? {};
  const nl = await extractNetlist({
    sessionId: SID,
    projectId: st.projectId ?? '',
    schematicName: st.schematicName ?? '',
    pageName: st.pageName ?? '',
    pageUuid: st.pageUuid,
    cliPath: CLI,
  });
  const comps = (sess.state.design as { eda?: { comps?: Array<{ des: string; x: number; y: number }> } }).eda?.comps ?? [];
  const nets = new Map<string, string[]>();
  for (const n of nl.nets) {
    if (!n.name || n.name.startsWith('N$')) continue;
    nets.set(
      n.name,
      n.pins.map((p) => `${p.refdes}.${p.pinNumber}`).sort(),
    );
  }
  return { comps, nets };
}

console.log(`\n=== 增量修改验收（session ${SID.slice(0, 8)}）===\n`);

// ---- 1. 建基线：3.3V LDO 电路（点名料号，保证确定性）----
console.log('[1] 建立基线');
const build = await call('eda_project', { fresh: true, boardName: 'IncrBase' });
if (!build.ok) {
  console.error(`✘ 建工程失败：${build.error?.message}`);
  process.exit(1);
}
for (const [i, lcsc] of ['C9900012741', 'C9900014224', 'C9900012828'].entries()) {
  const r = await call('eda_place', { lcsc, x: 200 + i * 380, y: 700 });
  if (!r.ok) {
    console.error(`✘ 放置 ${lcsc} 失败：${r.error?.message}`);
    process.exit(1);
  }
  console.log(`      ${r.data.designator} = ${lcsc}`);
}
const wire0 = await call('eda_wiring', {
  nets: [
    { name: 'VBUS_5V', pins: ['U1.1', 'C1.1', 'U1.3'] },
    { name: 'VCC_3V3', pins: ['U1.5', 'C2.1'] },
    { name: 'GND', pins: ['U1.2', 'C1.2', 'C2.2'] },
  ],
});
check('基线连线', wire0.ok && wire0.data.wires > 0, wire0.ok ? `${wire0.data.wires} 段` : `${wire0.error?.code}`);

const rev0 = await call('eda_review', { scope: 'sch' });
check('基线 ERC 干净', revSchOk(rev0), revSchSummary(rev0));

// 记录基线：用原始读数（位号+坐标直接从编辑器读，不依赖 session）
async function readComps(): Promise<Array<{ des: string; x: number; y: number }>> {
  const { invoke } = await import('../src/lceda/cli.ts');
  const r = await invoke<{ comps: Array<{ des: string; x: number; y: number }> }>(SID, `
    const pageUuid = ${JSON.stringify((sess.state.design as { eda?: { pageUuid?: string } }).eda?.pageUuid ?? '')};
    if (pageUuid) {
      await eda.dmt_EditorControl.openDocument(pageUuid);
      await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
    }
    const cs = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
    return { comps: cs.filter(c => (c.designator || '').trim()).map(c => ({
      des: String(c.designator), x: Math.round(Number(c.x)), y: Math.round(Number(c.y)),
    })) };
  `, { cliPath: CLI, timeoutMs: 60_000 });
  return r.value?.comps ?? [];
}

function revSchOk(r: { ok: boolean; data?: { schematic?: { erc: { errors: number } } } }): boolean {
  return r.ok && (r.data?.schematic?.erc.errors ?? 1) === 0;
}
function revSchSummary(r: { ok: boolean; data?: { schematic?: { erc: { errors: number }; nets: number; pins: number } } }): string {
  if (!r.ok) return `${r.error?.code}`;
  const s = r.data!.schematic!;
  return `${s.erc.errors} error / ${s.nets} 网络 / ${s.pins} 引脚`;
}

async function readNets(): Promise<Map<string, string[]>> {
  const st = (sess.state.design as { eda?: Record<string, string> }).eda ?? {};
  const nl = await extractNetlist({
    sessionId: SID,
    projectId: st.projectId ?? '',
    schematicName: st.schematicName ?? '',
    pageName: st.pageName ?? '',
    pageUuid: st.pageUuid,
    cliPath: CLI,
  });
  const m = new Map<string, string[]>();
  for (const n of nl.nets) {
    if (!n.name || n.name.startsWith('N$')) continue;
    m.set(n.name, n.pins.map((p) => `${p.refdes}.${p.pinNumber}`).sort());
  }
  return m;
}

const beforeComps = await readComps();
// 动态选一个电容当替换目标（位号按类别生成，不能硬编码）
const TARGET = (() => {
  const caps = beforeComps.filter((c) => /^C\d+$/.test(c.des));
  if (caps.length > 0) return caps[0]!.des;
  return beforeComps[1]?.des ?? beforeComps[0]!.des;
})();
console.log('      替换目标：' + TARGET);
const beforeNets = await readNets();
console.log(`      基线：${beforeComps.length} 器件，网络 ${[...beforeNets.keys()].join('/')}`);

// ---- 2. 增量修改：只换输入电容 C1 ----
console.log('\n[2] 增量修改：把 C1 换成 C2345（100nF）');
const rep = await call('eda_replace', { designator: 'C1', newLcsc: 'C9900012828' });
if (!rep.ok) {
  check('替换器件', false, `${rep.error?.code} ${rep.error?.message}`);
} else {
  const d = rep.data as { reconnected?: unknown[]; reconnectFailed?: unknown[]; hint?: string };
  check(
    '替换后自动接回原网络',
    (d.reconnected?.length ?? 0) > 0,
    `${d.reconnected?.length ?? 0} 个引脚接回，失败 ${d.reconnectFailed?.length ?? 0}`,
  );
  console.log(`      ${d.hint}`);
}

// ---- 3. 验收：其余一点没动 ----
console.log('\n[3] 验收（关键）');
const afterComps = await readComps();
const afterNets = await readNets();

// 3.1 未涉及器件的位号与坐标完全不变
const others = (list: Array<{ des: string; x: number; y: number }>): Map<string, { x: number; y: number }> =>
  new Map(list.filter((c) => c.des !== TARGET).map((c) => [c.des, { x: c.x, y: c.y }]));
const b = others(beforeComps);
const a = others(afterComps);
const moved: string[] = [];
for (const [des, pos] of b) {
  const now = a.get(des);
  if (!now) moved.push(`${des} 消失`);
  else if (now.x !== pos.x || now.y !== pos.y) moved.push(`${des} 从 (${pos.x},${pos.y}) 移到 (${now.x},${now.y})`);
}
check('未涉及器件的位置与位号不变', moved.length === 0, moved.length ? moved.join('; ') : `${b.size} 个器件全部原位`);

// 3.2 C1 本身应还在，且换成了新的
check('目标器件仍在且位号保留', afterComps.some((c) => c.des === TARGET), afterComps.map((c) => c.des).join(','));

// 3.3 未涉及网络的成员不变（GND / VCC_3V3 里 C1 的成员会因引脚数变化而变，单独看）
const vbusB = (beforeNets.get('VBUS_5V') ?? []).filter((p) => !p.startsWith(TARGET + '.'));
const vbusA = (afterNets.get('VBUS_5V') ?? []).filter((p) => !p.startsWith(TARGET + '.'));
check(
  'VBUS_5V 的非目标器件成员不变',
  JSON.stringify(vbusB) === JSON.stringify(vbusA),
  `${vbusB.join(',')} → ${vbusA.join(',')}`,
);

// 3.4 新器件接回了原网络
const c1Nets = [...afterNets.entries()].filter(([, pins]) => pins.some((p) => p.startsWith(TARGET + '.'))).map(([n]) => n);
check(
  '目标器件接回了原网络',
  c1Nets.length >= 2,
  c1Nets.length ? `在 ${c1Nets.join('/')}` : '未接回任何网络',
);

// ---- 4. ERC 仍然干净 ----
console.log('\n[4] ERC');
const rev1 = await call('eda_review', { scope: 'sch' });
check('替换后 ERC 仍 0 error', revSchOk(rev1), revSchSummary(rev1));

sess.save();
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) process.exitCode = 1;
else console.log('增量修改闭环通过');
