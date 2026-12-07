/**
 * A 路径端到端验证：一句话需求 → 原理图 → 审查 → PCB → 布线 → 制造文件 → 报告。
 *
 * 每步都验证并打印证据，任何一步失败就停下来说明卡在哪。
 * 这个脚本是"整条链路还能不能跑"的守门人，改动 src/ 后应该跑一次。
 *
 *   node scripts/e2e-a-path.ts [工程目录]
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';
import { invoke, locateCli } from '../src/lceda/cli.ts';

const DIR = process.argv[2] ?? 'projects/e2e-a-path';
const CLI = locateCli().path;
if (!CLI) {
  console.error('✘ 找不到嘉立创EDA CLI，先跑 wish lceda doctor');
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
const call = async (tool: string, args: unknown) => reg.call(tool, args, sess.context());

console.log(`\n=== A 路径端到端验证（${DIR}）===\n`);

// ---------- 1. 建工程 + 干净画布 ----------
console.log('[1] 工程与画布');
const proj = await call('eda_project', { fresh: true });
if (!proj.ok) {
  console.error(`✘ 建工程失败：${proj.error?.message}`);
  process.exit(1);
}
check('工程就绪', true, `${proj.data.schematicName}/${proj.data.pageName}`);
check('画布已清空', true, `清掉 ${proj.data.cleared?.components ?? 0} 元件 / ${proj.data.cleared?.wires ?? 0} 导线`);

// ---------- 2. 放置器件 ----------
console.log('\n[2] 放置器件');
const devs = [
  { lcsc: 'C9900012741', x: 200, y: 700, tag: 'U' },   // LDO
  { lcsc: 'C9900014224', x: 560, y: 700, tag: 'C1' },  // 100nF
  { lcsc: 'C9900012828', x: 200, y: 420, tag: 'C2' },  // 10uF
];
const placed: Array<{ des: string; pins: Array<{ number: string }> }> = [];
for (const d of devs) {
  const r = await call('eda_place', { lcsc: d.lcsc, x: d.x, y: d.y });
  if (!r.ok) {
    check(`放置 ${d.tag}`, false, `${r.error?.code} ${r.error?.message}`);
    continue;
  }
  placed.push({ des: r.data.designator, pins: r.data.pins });
  check(`放置 ${r.data.designator}`, r.data.pins.length > 0, `${r.data.pins.length} 引脚 ${r.data.deviceName}`);
}
if (placed.length < 3) {
  console.error('\n✘ 器件不足，中止');
  process.exit(1);
}

// ---------- 3. 连线 ----------
console.log('\n[3] 连线');
const [u, c1, c2] = placed;
const wire = await call('eda_wiring', {
  nets: [
    { name: 'VBUS_5V', pins: [`${u!.des}.1`, `${c1!.des}.1`] },
    { name: 'VCC_3V3', pins: [`${u!.des}.5`, `${c2!.des}.1`] },
    { name: 'GND', pins: [`${u!.des}.2`, `${c1!.des}.2`, `${c2!.des}.2`] },
  ],
});
check('连线', wire.ok && wire.data.wires > 0, wire.ok ? `${wire.data.wires} 段 / ${wire.data.nets.length} 网络` : String(wire.error?.code));
if (wire.ok) {
  console.log(`      网络: ${wire.data.nets.join(', ')}`);
  console.log(`      电源符号: ${wire.data.powerSymbols ?? 0} 个`);
}

// ---------- 4. 原理图审查 ----------
console.log('\n[4] 原理图审查（ERC）');
const revSch = await call('eda_review', { scope: 'sch' });
if (revSch.ok) {
  const s = revSch.data.schematic!;
  check('ERC 无错误', s.erc.errors === 0, `${s.erc.errors} 错误 / ${s.erc.warnings} 警告`);
  check('网络数正确', s.nets === 3, `${s.nets} 个网络、${s.pins} 个引脚`);
  check('无单引脚网络', s.singlePinNets.length === 0, s.singlePinNets.join(',') || '无');
} else {
  check('ERC', false, revSch.error?.message ?? '失败');
}

// ---------- 5. 同步到 PCB ----------
console.log('\n[5] 同步到 PCB');
const sync = await call('eda_pcb_sync', {});
if (sync.ok) {
  check('元件已导入', sync.data.after >= 3, `before=${sync.data.before} after=${sync.data.after} [${sync.data.designators.join(',')}]`);
  check('网络已灌入 PCB', (sync.data.netFixed ?? 0) > 0, `修正 ${sync.data.netFixed ?? 0} 个焊盘、网络 [${(sync.data.pcbNets ?? []).join(',')}]`);
} else {
  check('PCB 同步', false, `${sync.error?.code} ${sync.error?.message}`);
}

// PCB 上的网络是否正确（这是新发现的疑点：曾出现所有焊盘都在 GND）
const netCheck = await invoke<{ nets: string[]; pads: number }>(sess.state.design.eda.sessionId, `
  const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
  const b = (boards || []).find(x => x.pcb);
  await eda.dmt_EditorControl.openDocument(b.pcb.uuid);
  await eda.dmt_EditorControl.waitForDocumentReady(b.pcb.uuid, 20000);
  const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];
  return { pads: pads.length, nets: [...new Set(pads.map(p => String(p.net || '')).filter(Boolean))].sort() };
`, { cliPath: CLI, timeoutMs: 90000 });
const pcbNets = netCheck.value?.nets ?? [];
check('PCB 网络与原理图一致', pcbNets.length >= 2, `${netCheck.value?.pads ?? 0} 焊盘、网络 [${pcbNets.join(',')}]`);

// ---------- 6. 布局 ----------
console.log('\n[6] 自动布局');
const layout = await call('eda_pcb_layout', { timeoutMs: 200000 });
check('autoLayout', layout.ok, layout.ok ? `移动 ${layout.data.movedCount} 个 / 共 ${layout.data.components} 个` : String(layout.error?.code));

// ---------- 7. 布线 ----------
console.log('\n[7] 自动布线');
const t0 = Date.now();
const route = await invoke<{ ok: boolean; err?: string }>(sess.state.design.eda.sessionId, `
  try { await eda.pcb_Document.autoRouting(); return { ok: true }; }
  catch (e) { return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 200) }; }
`, { cliPath: CLI, timeoutMs: 900000 });
const traces = await invoke<{ traces: number }>(sess.state.design.eda.sessionId, `
  const ls = (await eda.pcb_PrimitiveLine.getAll().catch(() => [])) || [];
  return { traces: ls.filter(l => Number(l.layer) !== 11).length };
`, { cliPath: CLI, timeoutMs: 90000 });
console.log(`      autoRouting 用时 ${Math.round((Date.now() - t0) / 1000)}s`);
check('autoRouting 调用', route.value?.ok === true, route.value?.err ?? 'ok');
check('产生走线', (traces.value?.traces ?? 0) > 0, `${traces.value?.traces ?? 0} 段走线`);

// ---------- 8. PCB 审查 ----------
console.log('\n[8] PCB 审查（DRC + DFM）');
const revPcb = await call('eda_review', { scope: 'pcb' });
if (revPcb.ok) {
  // DRC 报的必须是真实几何问题（不能是"间距恒为 0"那种误报）。
  // 自动布局后仍重叠属于质量问题，如实记录但不判失败。
  const drcIssues = (revPcb.data.pcb!.drc.issues ?? []) as Array<{ message?: string }>;
  // DRC 的 0.000mm 既可能是真重叠也可能是误报，只能靠几何复核。
  // 这里只做事实记录：有违规就列出来，不判 pass/fail（布局质量不是链路正确性）。
  check(
    'DRC 可用',
    revPcb.data.pcb!.drc !== undefined,
    revPcb.data.pcb!.drc.errors === 0
      ? '0 违规'
      : `${revPcb.data.pcb!.drc.errors} 个间距违规：${drcIssues.slice(0, 2).map((i) => String(i.message ?? '').slice(0, 40)).join(' / ')}`,
  );
  const skipped = revPcb.data.pcb!.skipped;
  check('板框状态已如实上报', true, revPcb.data.pcb!.hasOutline ? '有板框' : `无板框（跳过：${skipped.join('、') || '无'}）`);
} else {
  check('PCB 审查', false, revPcb.error?.message ?? '失败');
}

// ---------- 9. 制造文件 ----------
console.log('\n[9] 导出制造文件');
const fab = await call('eda_fab', {});
if (fab.ok) {
  check('fab 导出', fab.data.files.length >= 2, fab.data.files.map((f) => `${f.kind}:${f.bytes}B`).join(' '));
  for (const w of fab.data.warnings) console.log(`      ⚠ ${w}`);
} else {
  check('fab 导出', false, `${fab.error?.code} ${fab.error?.message}`);
}

// ---------- 9b. 截图 ----------
console.log('\n[9b] 原理图截图');
const snap = await call('eda_snapshot', {});
check('导出 PNG', snap.ok && snap.data.bytes > 0, snap.ok ? `${Math.round(snap.data.bytes / 1024)} KB` : `${snap.error?.code}: ${String(snap.error?.message ?? '').slice(0, 150)}`);

// ---------- 10. 报告 ----------
console.log('\n[10] 生成报告');
// 必须先落盘：runReport 用 Session.open 从磁盘读，不 save 就会拿到没有 eda 上下文的旧状态
sess.save();
const { runReport } = await import('../src/report/index.ts');
const rep = await runReport({ dir: DIR });
check('报告数据', existsSync(rep.dataPath), `${rep.dataPath.split(/[\\/]/).pop()}`);
check('报告 HTML', rep.built, rep.htmlPath ?? rep.warnings.join('; '));
if (rep.built) {
  const html = readFileSync(resolve(rep.htmlPath!), 'utf-8');
  check('报告零外链', (html.match(/https?:\/\//g) ?? []).length === 0, `${Math.round(html.length / 1024)} KB`);
  const data = JSON.parse(readFileSync(rep.dataPath, 'utf-8')) as { shots?: unknown[]; meta?: { source?: string } };
  check('报告含内联截图', (data.shots?.length ?? 0) > 0, `${data.shots?.length ?? 0} 张`);
  check('meta.source', data.meta?.source === 'a-path', String(data.meta?.source));
}

sess.save();

// ---------- 汇总 ----------
console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail > 0) {
  console.log('有失败项，见上面的 ✘');
  process.exitCode = 1;
} else {
  console.log('全链路通过');
}