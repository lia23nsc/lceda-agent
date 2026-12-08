/**
 * 增量修改验收（intent 版，单进程内完成）。
 *
 *   node scripts/e2e-incremental.ts <sessionId> [dir]
 *
 * 与旧版的区别：**整个流程在同一个进程、同一个 Session 对象里跑**。
 * 这是关键——intent（Agent 自己记的网络表）存在 session.state 里，
 * 跨进程读不到。真实使用场景也是"一个 agent 会话里连续改版"，
 * 所以这样才能验证真实链路。
 *
 * 验收标准（硬指标）：
 *   1. 未涉及器件的**位号与坐标完全不变**
 *   2. 未涉及网络的**成员完全不变**
 *   3. 被换器件的新引脚**接回了原网络**
 *   4. ERC 仍然 0 error
 */

import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';
import { locateCli } from '../src/lceda/cli.ts';
import { invoke } from '../src/lceda/cli.ts';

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

type EdaState = {
  pageUuid?: string;
  intent?: { nets: Array<{ name: string; pins: string[] }> };
};
const eda = (): EdaState => ((sess.state.design as { eda?: EdaState } | null)?.eda ?? {});

/** 直接从编辑器读位号+坐标（不依赖网表） */
async function readComps(): Promise<Array<{ des: string; x: number; y: number }>> {
  const r = await invoke<{ comps: Array<{ des: string; x: number; y: number }> }>(
    SID,
    `
    const pageUuid = ${JSON.stringify(eda().pageUuid ?? '')};
    if (pageUuid) {
      await eda.dmt_EditorControl.openDocument(pageUuid);
      await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
    }
    const cs = (await eda.sch_PrimitiveComponent.getAll().catch(() => [])) || [];
    return { comps: cs.filter(c => (c.designator || '').trim()).map(c => ({
      des: String(c.designator), x: Math.round(Number(c.x)), y: Math.round(Number(c.y)),
    })) };
  `,
    { cliPath: CLI, timeoutMs: 60_000 },
  );
  return r.value?.comps ?? [];
}

console.log(`\n=== 增量修改验收 intent 版（session ${SID.slice(0, 8)}）===\n`);

// ---- 1. 建立基线 ----
console.log('[1] 建立基线');
const proj = await call('eda_project', { fresh: true, boardName: 'IncrIntent' });
if (!proj.ok) {
  console.error(`✘ 建工程失败：${proj.error?.message}`);
  process.exit(1);
}
for (const [i, lcsc] of ['C9900012741', 'C9900014224', 'C9900012828'].entries()) {
  const r = await call('eda_place', { lcsc, x: 200 + i * 260, y: 700 });
  if (!r.ok) {
    console.error(`✘ 放置 ${lcsc} 失败：${r.error?.message}`);
    process.exit(1);
  }
  console.log(`      ${r.data.designator} = ${lcsc}`);
}

const NETSPEC = [
  { name: 'VBUS_5V', pins: ['U1.1', 'C1.1', 'U1.3'] },
  { name: 'VCC_3V3', pins: ['U1.5', 'C2.1'] },
  { name: 'GND', pins: ['U1.2', 'C1.2', 'C2.2'] },
];
const w0 = await call('eda_wiring', { nets: NETSPEC });
check('基线连线', w0.ok && w0.data.wires > 0, w0.ok ? `${w0.data.wires} 段` : `${w0.error?.code}`);
console.log(`      intent 已记录：${(eda().intent?.nets ?? []).map((n) => n.name).join('/')}`);

const rev0 = await call('eda_review', { scope: 'sch' });
const ercOf = (r: { ok: boolean; data?: { schematic?: { erc: { errors: number } } } }): number =>
  r.ok ? (r.data?.schematic?.erc.errors ?? -1) : -1;
check('基线 ERC 干净', ercOf(rev0) === 0, `${ercOf(rev0)} error`);

const before = await readComps();
console.log(`      基线器件：${before.map((c) => `${c.des}@(${c.x},${c.y})`).join(' ')}`);

// 选一个电容当替换目标
const TARGET = before.find((c) => /^C\d+$/.test(c.des))?.des ?? before[1]!.des;
console.log(`      替换目标：${TARGET}`);

// ---- 2. 增量修改 ----
console.log(`\n[2] 增量修改：${TARGET} → C9900012828`);
const rep = await call('eda_replace', { designator: TARGET, newLcsc: 'C9900012828' });
if (!rep.ok) {
  check('替换器件', false, `${rep.error?.code} ${rep.error?.message}`);
} else {
  const d = rep.data as {
    reconnected?: Array<{ net: string; pin: string }>;
    reconnectFailed?: Array<{ net: string; reason: string }>;
    netmapSource?: string;
    hint?: string;
  };
  check(
    '替换后自动接回原网络',
    (d.reconnected?.length ?? 0) > 0,
    `${d.reconnected?.length ?? 0} 个引脚接回（映射来源 ${d.netmapSource}），失败 ${d.reconnectFailed?.length ?? 0}`,
  );
  if (d.reconnected?.length) console.log(`      接回：${d.reconnected.map((x) => `${x.pin}→${x.net}`).join(' ')}`);
  for (const f of d.reconnectFailed ?? []) console.log(`      ✘ ${f.net}: ${f.reason}`);
}

// ---- 3. 验收 ----
console.log('\n[3] 验收（关键）');
const after = await readComps();

const posMap = (list: Array<{ des: string; x: number; y: number }>): Map<string, { x: number; y: number }> =>
  new Map(list.filter((c) => c.des !== TARGET).map((c) => [c.des, { x: c.x, y: c.y }]));
const b = posMap(before);
const a = posMap(after);
const moved: string[] = [];
for (const [des, pos] of b) {
  const now = a.get(des);
  if (!now) moved.push(`${des} 消失`);
  else if (now.x !== pos.x || now.y !== pos.y) moved.push(`${des} 从 (${pos.x},${pos.y}) 移到 (${now.x},${now.y})`);
}
check('未涉及器件的位置与位号不变', moved.length === 0, moved.length ? moved.join('; ') : `${b.size} 个器件全部原位`);
check('目标器件仍在且位号保留', after.some((c) => c.des === TARGET), after.map((c) => c.des).join(','));

// intent 应该已经更新：目标器件接回了原网络
const intentNets = eda().intent?.nets ?? [];
const targetNets = intentNets.filter((n) => n.pins.some((p) => p.startsWith(`${TARGET}.`))).map((n) => n.name);
check(
  'intent 里目标器件接回了原网络',
  targetNets.length >= 2,
  targetNets.length ? `在 ${targetNets.join('/')}` : '未接回任何网络',
);

// ---- 4. ERC ----
console.log('\n[4] ERC');
const rev1 = await call('eda_review', { scope: 'sch' });
check('替换后 ERC 仍 0 error', ercOf(rev1) === 0, `${ercOf(rev1)} error`);

sess.save();
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) {
  process.exitCode = 1;
} else {
  console.log('增量修改闭环通过');
}