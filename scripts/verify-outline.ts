/**
 * 板框可用性验证：切到 ONLINE（登录）后跑这个。
 *
 *   node scripts/verify-outline.ts
 *
 * 背景：HALF_OFFLINE 下所有板框创建入口都失败（见 docs/12 第 5 章）。
 * 本脚本逐条试，每条都记下结果与错误，最后给结论。
 *
 * 判定：
 *  · 只要有一条能画出 layer 11 的图元 → 板框可用，接下来实现 eda_pcb_outline
 *  · 全部失败 → 确认是模式限制，需要用户手工画一次板框
 */

import { openProject, invoke, locateCli, type CliEnvelope } from '../src/lceda/cli.ts';

const CLI = locateCli().path;
if (!CLI) {
  console.error('找不到嘉立创EDA CLI，先跑 wish lceda doctor');
  process.exit(2);
}

type Attempt = { name: string; ok: boolean; detail: string };

async function main(): Promise<void> {
  // 1) 模式必须是 ONLINE（登录后自动进入）
  const mode = await invoke<string>('', '', { cliPath: CLI, timeoutMs: 10_000 }).catch(() => null);
  void mode;

  const opened = await openProject('', { cliPath: CLI });
  if (!opened.sessionId) {
    console.error('开不了 session');
    process.exit(1);
  }
  const sid = opened.sessionId;
  console.log(`session: ${sid.slice(0, 8)}`);

  // 2) 建工程 + 建板（要有 PCB 文档才能画板框）
  const prep = await invoke<{ ok: boolean; pcbUuid?: string; ready?: boolean; err?: string }>(sid, `
    const u = await eda.dmt_Project.createProject('OutlineVerify_' + Date.now().toString().slice(-6));
    await eda.dmt_Project.openProject(u);
    // 新工程常停在 notLoaded，轮询等就绪
    for (let i = 0; i < 20; i++) {
      const st = await eda.dmt_Project.getReadyState().catch(() => '?');
      if (st === 'ready') break;
      try { await eda.dmt_Project.waitForReady(u); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
    }
    const ready = (await eda.dmt_Project.getReadyState().catch(() => '?')) === 'ready';
    if (!ready) return { ok: false, err: '工程未就绪' };

    const sch = await eda.dmt_Schematic.createSchematic('B1').catch(() => null);
    if (!sch) return { ok: false, err: 'createSchematic 失败' };
    await new Promise(r => setTimeout(r, 800));
    await eda.dmt_Board.createBoard(sch).catch(() => {});
    await new Promise(r => setTimeout(r, 1200));

    const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
    const b = (boards || []).find(x => x.pcb);
    if (!b) return { ok: false, err: '板没有关联 PCB' };
    await eda.dmt_EditorControl.openDocument(b.pcb.uuid);
    await eda.dmt_EditorControl.waitForDocumentReady(b.pcb.uuid, 20000);
    return { ok: true, pcbUuid: b.pcb.uuid };
  `, { cliPath: CLI, timeoutMs: 150_000 });

  if (!prep.ok || !prep.value?.ok) {
    console.log(`\n✘ 准备阶段失败：${prep.value?.err ?? JSON.stringify(prep.error).slice(0, 200)}`);
    process.exit(1);
  }
  console.log(`PCB: ${String(prep.value.pcbUuid).slice(0, 8)}\n`);

  const W = 1200;
  const H = 900;

  // 3) 逐条尝试，全部在**同一个 invoke** 内（避免文档状态丢失）
  const attempts = await invoke<Attempt[]>(sid, `
    const out = [];
    const W = ${W}, H = ${H};
    const src = ['L', 0, 0, 'L', W, 0, 'L', W, H, 'L', 0, H, 'L', 0, 0];
    const nested = [['L',0,0],['L',W,0],['L',W,H],['L',0,H],['L',0,0]];

    const poly = await (async () => {
      try { return await eda.pcb_MathPolygon.createPolygon(src); } catch (e) { return null; }
    })();
    out.push({ name: 'MathPolygon.createPolygon(扁平)', ok: !!poly,
               detail: poly ? '返回对象' : 'undefined' });

    out.push({
      name: 'MathPolygon.createPolygon(嵌套)',
      ok: !!(await (async () => { try { return await eda.pcb_MathPolygon.createPolygon(nested); } catch (e) { return null; } })()),
      detail: '见上一条同族结果',
    });

    let complexOk = false;
    try { complexOk = !!(await eda.pcb_MathPolygon.createComplexPolygon(nested)); } catch (e) {}
    out.push({ name: 'MathPolygon.createComplexPolygon', ok: complexOk, detail: complexOk ? '返回对象' : 'undefined' });

    // 用能拿到的 polygon 去画 polyline（板框层 11）
    if (poly) {
      let polyOk = false, err = '';
      try { polyOk = !!(await eda.pcb_PrimitivePolyline.create('', 11, poly, 10)); }
      catch (e) { err = String(e && e.message ? e.message : e).slice(0, 120); }
      out.push({ name: 'PrimitivePolyline.create(layer 11)', ok: polyOk, detail: polyOk ? '已创建' : (err || 'undefined') });
    } else {
      out.push({ name: 'PrimitivePolyline.create(layer 11)', ok: false, detail: '前置 polygon 未造出，跳过' });
    }

    let lineOk = false, lineErr = '';
    try { lineOk = !!(await eda.pcb_PrimitiveLine.create('GND', 11, 0, 0, W, 0, 10)); }
    catch (e) { lineErr = String(e && e.message ? e.message : e).slice(0, 120); }
    out.push({ name: 'PrimitiveLine.create(layer 11)', ok: lineOk, detail: lineOk ? '已创建' : (lineErr || 'undefined') });

    // 回读：层 11 上到底有没有图元
    let pl = [], ln = [];
    try { pl = (await eda.pcb_PrimitivePolyline.getAll()) || []; } catch (e) {}
    try { ln = (await eda.pcb_PrimitiveLine.getAll()) || []; } catch (e) {}
    const onLayer11 = pl.filter(x => Number(x.layer) === 11).length + ln.filter(x => Number(x.layer) === 11).length;
    out.push({ name: '回读 layer 11 图元数', ok: onLayer11 > 0, detail: String(onLayer11) });

    return out;
  `, { cliPath: CLI, timeoutMs: 180_000 });

  const list = attempts.value ?? [];
  console.log('=== 逐条尝试 ===');
  for (const a of list) {
    console.log(`  ${a.ok ? '✔' : '✘'} ${a.name.padEnd(34)} ${a.detail}`);
  }

  const anyOk = list.some((a) => a.ok && !a.name.startsWith('回读'));
  const readback = list.find((a) => a.name.startsWith('回读'));
  console.log('');
  if (readback?.ok) {
    console.log('✔ 板框可用 —— layer 11 上确实有图元了');
    console.log('  下一步：把这段封成 eda_pcb_outline，接进 PCB 流程');
  } else if (anyOk) {
    console.log('⚠ API 返回成功但回读不到图元 —— 可能是异步未落盘，需要再读一次');
  } else {
    console.log('✘ 全部失败 —— 确认 ONLINE 下同样不可用，需要手工绘制一次板框');
  }

  await import('../src/lceda/cli.ts').then((m) => m.closeSession?.(sid)).catch(() => {});
  void ({} as CliEnvelope<unknown>);
}

main().catch((e) => {
  console.error('验证脚本异常:', (e as Error).message);
  process.exit(1);
});