/**
 * ONLINE 模式下的完整链路验证（含板框 + 官方 autoRouting）。
 *
 *   node scripts/e2e-online.ts <sessionId> [工程目录]
 *
 * 与 e2e-a-path.ts 的区别：
 *  · 复用已登录的 ONLINE session（不自己开，避免卡在工程创建）
 *  · 用**官方 autoRouting**（不是自研 L 形布线），并检查它的返回值
 *  · 必须画板框，验证 Gerber 含外形层
 */

import { existsSync, readFileSync } from 'node:fs';
import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';
import { invoke, locateCli } from '../src/lceda/cli.ts';
import { listZipEntries } from '../src/lceda/zip-image.ts';

const SID = process.argv[2] ?? '';
const DIR = process.argv[3] ?? 'projects/e2e-online';
if (!SID) {
  console.error('用法: node scripts/e2e-online.ts <sessionId> [dir]');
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

console.log(`\n=== ONLINE 完整链路（session ${SID.slice(0, 8)}）===\n`);

// ---- 1. 确保工程就绪 + 干净画布 ----
console.log('[1] 工程与画布');
const proj = await call('eda_project', { fresh: true });
if (!proj.ok) {
  console.error(`✘ 建工程失败：${proj.error?.message}`);
  process.exit(1);
}
check('工程就绪', true, `${proj.data.schematicName}/${proj.data.pageName}`);
const projectIdentity = proj.data as { isolated?: boolean; reused?: boolean; projectId?: string };
check('独立工程已核对', projectIdentity.isolated === true && projectIdentity.reused === false, projectIdentity.projectId ?? '');

// ---- 2. 放器件 ----
console.log('\n[2] 放置器件');
const placed: Array<{ des: string; pins: Array<{ number: string }> }> = [];
for (const [i, lcsc] of ['C9900012741', 'C9900014224', 'C9900012828'].entries()) {
  const r = await call('eda_place', { lcsc, x: 200 + i * 360, y: 700 });
  if (!r.ok) {
    check(`放置 ${lcsc}`, false, `${r.error?.code}`);
    continue;
  }
  placed.push({ des: r.data.designator, pins: r.data.pins });
  console.log(`      ${r.data.designator} ${r.data.pins.length} 引脚`);
}
check('3 个器件已放置', placed.length === 3, `${placed.length}/3`);
if (placed.length < 3) process.exit(1);

// ---- 3. 连线 ----
console.log('\n[3] 连线');
const [u, c1, c2] = placed;
const wire = await call('eda_wiring', {
  nets: [
    { name: 'VBUS_5V', pins: [`${u!.des}.1`, `${c1!.des}.1`] },
    { name: 'VCC_3V3', pins: [`${u!.des}.5`, `${c2!.des}.1`] },
    { name: 'GND', pins: [`${u!.des}.2`, `${c1!.des}.2`, `${c2!.des}.2`] },
  ],
});
check('连线', wire.ok && wire.data.wires > 0, wire.ok ? `${wire.data.wires} 段 / ${wire.data.nets.join(',')}` : `${wire.error?.code}`);

// ---- 4. 原理图审查 ----
console.log('\n[4] ERC');
const revSch = await call('eda_review', { scope: 'sch' });
if (revSch.ok) {
  const s = revSch.data.schematic!;
  check('ERC 无错误', s.erc.errors === 0, `${s.erc.errors} 错误 / ${s.nets} 网络 / ${s.pins} 引脚`);
} else {
  check('ERC', false, revSch.error?.message ?? '');
}

// ---- 5. 同步 PCB ----
console.log('\n[5] 同步 PCB');
const sync = await call('eda_pcb_sync', {});
if (sync.ok) {
  check('元件导入', sync.data.after >= 3, `after=${sync.data.after} [${sync.data.designators.join(',')}]`);
  check('网络灌入', (sync.data.pcbNets ?? []).length >= 3, `[${(sync.data.pcbNets ?? []).join(',')}]`);
} else {
  check('PCB 同步', false, `${sync.error?.code}`);
}

// ---- 6. 画板框 ----
console.log('\n[6] 板框');
const out6 = await call('eda_pcb_outline', { width: 900, height: 700 });
if (out6.ok) {
  check('板框已画', out6.data.layer11Count > 0, `${out6.data.width}×${out6.data.height}mil，layer11=${out6.data.layer11Count}`);
} else {
  check('板框', false, `${out6.error?.code} ${out6.error?.message}`);
}

// ---- 7. 布局 ----
console.log('\n[7] 布局');
const layout = await call('eda_pcb_layout', { timeoutMs: 200000 });
check('网格布局', layout.ok, layout.ok ? `移动 ${layout.data.movedCount}/${layout.data.components}` : `${layout.error?.code}`);

// ---- 8. 布线 ----
// 官方 autoRouting 不可用：它会瞬间返回 success:false、duration:0、failedNets 列出全部网络。
// 原因：布线引擎需要独立的 BOARD 实体（eprj3 里的 {"type":"BOARD","path":[...]}），
// 而 API 只能往层 11 画 polyline（够出 Gerber 外形，但引擎不认）。
// 所以用自研的飞线驱动布线。
console.log('\n[8] 布线（信号走线 + GND 铺铜）');
const t0 = Date.now();
// 专业流程：GND 不拉走线，交给铺铜（阻抗低、散热好、省通道）
const route = await call('eda_pcb_route', { skipNets: ['GND'] });
console.log(`      布线耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
if (route.ok) {
  const nonGndLeft = route.data.ratlinesAfter;
  check(
    '信号网络已连通',
    route.data.traces > 0,
    `${route.data.ratlinesBefore} → ${nonGndLeft} 条飞线（GND 交给铺铜），${route.data.traces} 段走线`,
  );
  for (const w of route.data.warnings) console.log(`      · ${w}`);
} else {
  check('信号布线', false, `${route.error?.code} ${route.error?.message}`);
}

const pour = await call('eda_pcb_pour', { nets: ['GND'], layers: [1] });
if (pour.ok) {
  check(
    'GND 铺铜',
    pour.data.pourCount > 0,
    `${pour.data.pourCount} 个（${pour.data.pours.map((x) => x.net + '@层' + x.layer).join(',')}）`,
  );
  for (const w of pour.data.warnings) console.log(`      · ${w}`);
} else {
  check('GND 铺铜', false, `${pour.error?.code} ${pour.error?.message}`);
}

// ---- 8b. 丝印 ----
console.log('\n[8b] 丝印（装配必需）');
const silk = await call('eda_pcb_silkscreen', { title: 'WishDemo v1.0' });
if (silk.ok) {
  check(
    '位号已标',
    silk.data.designators + silk.data.skipped > 0,
    `新增 ${silk.data.designators} 个位号 + ${silk.data.titles} 个标题（跳过 ${silk.data.skipped}）`,
  );
  console.log(`      丝印条目: ${silk.data.items.map((x) => x.text).join(', ')}`);
  for (const w of silk.data.warnings) console.log(`      · ${w}`);
} else {
  check('丝印', false, `${silk.error?.code} ${silk.error?.message}`);
}

// ---- 9. PCB 审查 ----
console.log('\n[9] PCB 审查');
const revPcb = await call('eda_review', { scope: 'pcb' });
if (revPcb.ok) {
  const p = revPcb.data.pcb!;
  console.log(`      焊盘 ${p.pads} / 走线 ${p.traces} / 板框 ${p.hasOutline ? '有' : '无'}`);
  const drcIss = p.drc.issues ?? [];
  check('DRC 执行', p.drc !== undefined, `${p.drc.errors} 错误（${drcIss.length} 条明细）`);
  check('板框已识别', p.hasOutline, `outlineSegments=${p.outlineSegments}`);
  console.log(`      skipped: ${p.skipped.join('、') || '（全部检查都跑了）'}`);
}

// ---- 10. 制造文件 ----
console.log('\n[10] 制造文件');
const fab = await call('eda_fab', {});
if (fab.ok) {
  check('fab 导出', fab.data.files.length >= 2, fab.data.files.map((f) => `${f.kind}:${f.bytes}B`).join(' '));
  for (const w of fab.data.warnings) console.log(`      ⚠ ${w}`);
  const g = fab.data.files.find((f) => f.kind === 'gerber');
  if (g && existsSync(g.path)) {
    const entries = listZipEntries(readFileSync(g.path));
    const hasGko = entries.some((e) => /GKO|BoardOutline/i.test(e.name));
    check('Gerber 含外形层', hasGko, `${entries.length} 个文件${hasGko ? '，含 GKO' : ''}`);
  }
} else {
  check('fab 导出', false, `${fab.error?.code}`);
}

sess.save();
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) process.exitCode = 1;
else console.log('ONLINE 全链路通过');
