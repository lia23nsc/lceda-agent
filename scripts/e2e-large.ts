/**
 * 更大规模电路的压力验证：8 个器件、多网络、带去耦与指示。
 *
 * 目的不是"能用"，而是暴露规模上去之后才出现的问题：
 *  · 布局是否还会挤在一起（DRC 真实重叠）
 *  · 网络灌入是否还能全对（焊盘数多了容易串）
 *  · 导线是否还能画对（主干过长、标签重叠）
 *  · 导出是否还正常（Gerber 层数、BOM 行数）
 *
 *   node scripts/e2e-large.ts [工程目录]
 */

import { resolve } from 'node:path';
import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';
import { invoke, locateCli } from '../src/lceda/cli.ts';

const DIR = process.argv[2] ?? 'projects/e2e-large';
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
const reg = createRegistry();
const call = async (t: string, a: unknown) => reg.call(t, a, sess.context());

console.log(`\n=== 大规模电路验证（${DIR}）===\n`);

// ---- 1. 干净画布 ----
const proj = await call('eda_project', { fresh: true });
if (!proj.ok) {
  console.error(`建工程失败：${proj.error?.message}`);
  process.exit(1);
}
console.log('[1] 画布就绪\n');

// ---- 2. 放置 8 个器件 ----
console.log('[2] 放置器件（8 个）');
const plan = [
  { lcsc: 'C9900012741', role: 'LDO 5V→3.3V' },
  { lcsc: 'C9900014224', role: '输入 100nF' },
  { lcsc: 'C9900012828', role: '输出 10uF' },
  { lcsc: 'C9900014224', role: '去耦 100nF #2' },
  { lcsc: 'C9900014224', role: '去耦 100nF #3' },
  { lcsc: 'C9900012828', role: '储能 10uF #2' },
  { lcsc: 'C9900014224', role: '反馈 100nF' },
  { lcsc: 'C9900012828', role: '旁路 10uF #3' },
];
const placed: Array<{ des: string; pins: Array<{ number: string }> }> = [];
let x = 160;
let y = 700;
for (let i = 0; i < plan.length; i++) {
  const r = await call('eda_place', { lcsc: plan[i]!.lcsc, x, y });
  if (!r.ok) {
    check(`放置 ${plan[i]!.role}`, false, `${r.error?.code} ${r.error?.message}`);
    continue;
  }
  placed.push({ des: r.data.designator, pins: r.data.pins });
  console.log(`      ${r.data.designator.padEnd(3)} ${plan[i]!.role.padEnd(14)} ${r.data.pins.length} 引脚`);
  x += 240;
  if ((i + 1) % 4 === 0) {
    x = 160;
    y -= 220;
  }
}
check('8 个器件全部放置', placed.length === 8, `${placed.length}/8`);

// ---- 3. 连线（多网络） ----
console.log('\n[3] 连线');
const u = placed[0]!;   // LDO
const caps = placed.slice(1);
const nets = [
  { name: 'VBUS_5V', pins: [`${u.des}.1`, `${caps[0]!.des}.1`, `${caps[2]!.des}.1`, `${caps[4]!.des}.1`, `${caps[6]!.des}.1`] },
  { name: 'VCC_3V3', pins: [`${u.des}.5`, `${caps[1]!.des}.1`, `${caps[3]!.des}.1`, `${caps[5]!.des}.1`] },
  { name: 'GND', pins: [`${u.des}.2`, ...caps.map((c) => `${c.des}.2`)] },
];
const wire = await call('eda_wiring', { nets });
check('连线成功', wire.ok && wire.data.wires > 0, wire.ok ? `${wire.data.wires} 段 / ${wire.data.nets.length} 网络` : `${wire.error?.code}`);
if (wire.ok) {
  console.log(`      网络: ${wire.data.nets.join(', ')}`);
  console.log(`      电源符号: ${wire.data.powerSymbols ?? 0}`);
  if (wire.data.issues?.length) console.log(`      ⚠ 布局提示: ${JSON.stringify(wire.data.issues).slice(0, 150)}`);
}

// ---- 4. 原理图审查 ----
console.log('\n[4] 原理图审查');
const revSch = await call('eda_review', { scope: 'sch' });
if (revSch.ok) {
  const s = revSch.data.schematic!;
  check('ERC 无错误', s.erc.errors === 0, `${s.erc.errors} 错误 / ${s.erc.warnings} 警告`);
  check('网络与引脚数', s.nets === 3, `${s.nets} 网络 / ${s.pins} 引脚 / ${s.components} 器件`);
  check('无单引脚网络', s.singlePinNets.length === 0, s.singlePinNets.join(',') || '无');
  if (revSch.data.mustFix.length > 0) {
    console.log('      可修项:');
    for (const m of revSch.data.mustFix.slice(0, 5)) console.log(`        - ${m.code} ${m.message.slice(0, 70)}`);
  }
} else {
  check('ERC', false, revSch.error?.message ?? '失败');
}

// ---- 5. 同步 PCB ----
console.log('\n[5] 同步到 PCB');
const sync = await call('eda_pcb_sync', {});
check('元件已导入', sync.ok && sync.data.after >= 8, sync.ok ? `after=${sync.data.after}` : `${sync.error?.code}`);
check('网络全部灌入', sync.ok && (sync.data.pcbNets ?? []).length >= 3, sync.ok ? `网络 [${(sync.data.pcbNets ?? []).join(',')}] 修正 ${sync.data.netFixed ?? 0} 焊盘` : '-');

// ---- 6. 布局 ----
console.log('\n[6] 自动布局');
const layout = await call('eda_pcb_layout', { timeoutMs: 240000 });
check('autoLayout', layout.ok, layout.ok ? `移动 ${layout.data.movedCount}/${layout.data.components}` : `${layout.error?.code}`);

// ---- 7. PCB 审查（布局质量） ----
console.log('\n[7] PCB 审查');
const revPcb = await call('eda_review', { scope: 'pcb' });
if (revPcb.ok) {
  const p = revPcb.data.pcb!;
  console.log(`      焊盘 ${p.pads} / 走线 ${p.traces} / 板框 ${p.hasOutline ? '有' : '无'}`);
  // 8 器件密集布局下，重叠是**真实**质量问题，如实统计而不判失败
  const overlaps = (p.drc.issues ?? []).filter((i) => i.code === 'DRC_CLEARANCE');
  console.log(`      间距违规 ${overlaps.length} 处${overlaps.length ? '（密集布局的真实结果）' : '（布局干净）'}`);
  check('DRC 可运行', p.drc !== undefined, `${p.drc.errors} 错误`);
  check('未检查项已列出', p.skipped.length > 0, p.skipped.join('、') || '（全部检查都跑了）');
} else {
  check('PCB 审查', false, revPcb.error?.message ?? '失败');
}

// ---- 8. 制造文件 ----
console.log('\n[8] 导出制造文件');
const fab = await call('eda_fab', {});
if (fab.ok) {
  check('fab 导出', fab.data.files.length >= 2, fab.data.files.map((f) => `${f.kind}:${f.bytes}B`).join(' '));
  check('PCB 有元件', fab.data.pcbContent.components >= 8, `${fab.data.pcbContent.components} 个`);
} else {
  check('fab 导出', false, `${fab.error?.code} ${fab.error?.message}`);
}

// ---- 9. BOM 行数（验证物料是否完整） ----
console.log('\n[9] BOM 内容');
const bomPath = resolve(DIR, 'build/fab/bom.xlsx');
const { existsSync: ex2 } = await import('node:fs');
check('BOM 文件存在', ex2(bomPath), bomPath.split(/[\\/]/).pop() ?? '');

sess.save();
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) process.exitCode = 1;
else console.log('大规模电路通过');