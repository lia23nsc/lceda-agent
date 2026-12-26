#!/usr/bin/env node
/**
 * wish CLI —— 内核的确定性入口。
 *
 * 子命令：
 *   init <dir>     创建工程
 *   tools          列出 12 个工具及其实现状态
 *   run <dir>      跑确定性流水线：生成 → 校验 → 导出
 *   status <dir>   查看工程状态（rev / 锁 / 产物）
 *   mcp <dir>      以 MCP Server 方式启动（stdio）
 *
 * 所有命令都不依赖 LLM——这是它可以进 CI 的原因。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Session } from './agent/session.ts';
import { Pipeline } from './agent/loop.ts';
import { createRegistry } from './tools/index.ts';
import { McpServer } from './mcp/server.ts';
import { Scheduler, formatInterval, parseInterval, type TaskKind } from './agent/scheduler.ts';
import { wishToSpec } from './agents/wisher.ts';
import { acceptanceModelId, resolveProvider } from './agents/key-source.ts';
import { AUTO_ID } from './design/recipes/typec-selection.ts';
import { reconcile } from './agent/reconcile.ts';
import { resumePlacement, RULE_ID, runTypecReference, ReferenceSetupError } from './agents/typec-reference.ts';
import { planParts } from './agents/architect.ts';
import { planWiring, type PlacedPart } from './agents/wirer.ts';
import { tryTopology } from './agents/topologies.ts';
import { supplementPassives } from './agents/supplement.ts';
import type { LocalPart } from './lib/partlib/local-lib.ts';
import { loadPool } from './lib/partlib/part-pool.ts';
import { readLocalPart } from './lib/partlib/local-lib.ts';
import { buildPartsTriad } from './kernel/emitter/part-builder.ts';
import { repairWiring, ercDiagnosticsForRepair } from './agents/repair.ts';
import { abuild } from './agents/abuild.ts';
import { runEdaAgent } from './agents/eda-agent.ts';
import { locateCli, doctor, openProject, invoke, queryApi, listSessions, queryMode } from './lceda/cli.ts';
import type { Diagnostic } from './lib/eprj3/validate.ts';
import { TranscriptStore } from './agent/transcript.ts';
import { buildCapabilities } from './agents/capabilities.ts';

const [, , cmd, ...rest] = process.argv;

function usage(): void {
  console.log(`wish —— 硬件设计 Agent 内核

用法:
  wish init <dir>              创建工程（自动建立首个备份）
  wish tools                   列出工具
  wish run <dir>               生成 → 校验 → 导出（每步自动备份）
  wish status <dir>            工程状态 + 备份情况
  wish snapshot <dir> [-m 说明] 手动创建备份
  wish snapshots <dir>         列出全部备份
  wish restore <dir> <rev>     回滚到指定版本（回滚前自动存一份当前状态）
  wish diff <dir> [a] [b]      比较两个版本（默认最近两个）
  wish schedule list <dir>                    查看定时任务
  wish schedule add <dir> <kind> --every 30m  新增任务（kind: price-refresh | snapshot-gc）
  wish schedule rm|enable|disable <dir> <id>
  wish daemon <dir> [--once] [--tick 30s]     启动内置调度器（不依赖宿主）
  wish build "<一句话需求>" [dir]             完整链路：Spec→选型→原理图→PCB→校验→导出
  wish ask "<一句话需求>" [dir]               只跑第一步：需求→Spec
  wish lceda doctor            探测嘉立创EDA CLI（A 路径前置条件）
  wish lceda open <工程>       打开工程并返回 session
  wish lceda api <关键词>      查官方 API 签名
  wish agent "<目标>" [dir] [--max-steps 40] [--resume] [--require-fab]  让 agent 自主画图（A 路径）
  wish agent research "需求" --online --architecture 仓外任务文件  仅规划，独立确认文件由 WISH_CONFIRMED_CLAIMS 指定
  wish agent research "需求" --online [--ref 位号 | --table 仓外真值表] [--cache 仓外目录 [--catalog 授权索引]] [--blind] [--verify | --netlist | --draw 仓外新目录]
      核查器件或编译网表，向模型发送手册摘录并按需开启嘉立创只读查库。--blind 跳过工程经验。
  wish agent research "需求" --online --system 仓外系统条件 (--netlist | --draw 仓外新目录 [--pcb 仓外机械条件])
      依照已审核的主控与传感器资料规划单电源温湿度采集系统。--pcb 版本 1 执行双层布局，版本 2 按 rules 继续布线并重开核查，版本 3 按 ground 追加回流孔、铺铜与制造包复核。
      新板 sides 默认 prefer-top，设为 top 则限定全顶层。ground.maxDetourMil 缺省或 0 时要求直接回流，正值不得超过 maxReturnMil。
  wish agent power-review <已验收目录> [规则.json]
  wish agent power-plan <需求.json> [--budget-only | [--from 已验收目录] [--build 新目录]]
  wish agent typec-reference <新目录> (--reference-parts | --auto-parts) --require-fab [--deterministic] [--goal "需求"] [--max-steps 24]
                                                                        固定 USB-C 参考流程
  wish agent resume-placement <dir>  复核自动选型的放置回执并继续执行
  wish agent reconcile <dir>  核对并结算一次已保存的成功回执
  wish transcripts <dir>       查看 agent 运行历史
  wish report <dir> [--data-only] [--fab-dir <路径>]     生成静态审阅台报告
  wish capabilities            输出工具清单 + schema + 环境状态（自描述）
  wish history                 （scripts/history.ts）查看代码/运行/快照三层历史
  wish mcp <dir>               以 MCP Server 启动（stdio）
`);
}

function listTools(): void {
  const reg = createRegistry();
  console.log(`工具清单（${reg.list().length} 个）:\n`);
  for (const t of reg.list()) {
    const mark = t.implemented ? '✔' : '·';
    console.log(`  ${mark} ${t.name.padEnd(22)} ${t.title}`);
    if (!t.implemented) console.log(`     ${' '.repeat(22)} 未实现（调用会返回 TOOL_NOT_IMPLEMENTED）`);
  }
  const done = reg.list().filter((t) => t.implemented).length;
  console.log(`\n已实现 ${done} / ${reg.list().length}`);
}

async function run(dir: string): Promise<void> {
  const session = Session.openOrCreate(dir, (m) => console.log(`  ${m}`));
  const reg = createRegistry();
  const pipeline = new Pipeline(reg, session);

  console.log(`▶ 工程: ${session.state.projectDir}`);
  console.log('▶ 执行流水线');
  const result = await pipeline.run([
    { tool: 'wish_gen_schematic' },
    { tool: 'wish_verify' },
    { tool: 'wish_export' },
  ]);

  console.log(`\n${result.ok ? '✔' : '✘'} ${result.summary}`);
  if (result.artifacts.length) {
    console.log(`  产物: ${result.artifacts.join(', ')}`);
    console.log(`  修订: rev ${session.currentRev}`);
  }
  process.exitCode = result.ok ? 0 : 1;
}

function status(dir: string): void {
  const session = Session.open(dir);
  const s = session.state;
  console.log(`工程: ${s.projectDir}`);
  console.log(`当前版本: rev ${session.currentRev}（共 ${s.revisions.length} 次）`);
  console.log(`锁定约束: ${s.locks.length} 条`);
  for (const l of s.locks) console.log(`  - [${l.strength}] ${l.id} ${l.text}`);
  console.log(`产物: ${s.artifacts.length} 个`);
  for (const a of s.artifacts) console.log(`  - ${a.path} (${a.bytes}B) ${a.sha256.slice(0, 12)}…`);
  const snaps = session.listSnapshots();
  const size = session.snapshots.size();
  console.log(`备份: ${snaps.length} 个快照，${size.objects} 个对象，${(size.bytes / 1024).toFixed(1)} KB`);
  if (snaps.length) {
    const last = snaps.at(-1)!;
    console.log(`  最新: rev ${last.rev} — ${last.reason}（${Object.keys(last.files).length} 个文件）`);
  }
}

/** 列出全部备份 */
function snapshotsCmd(dir: string): void {
  const session = Session.open(dir);
  const snaps = session.listSnapshots();
  if (snaps.length === 0) {
    console.log('还没有任何备份。运行 wish run 或 wish snapshot 会自动创建。');
    return;
  }
  console.log(`备份列表（${snaps.length} 个）:\n`);
  console.log('  rev   时间                  文件数  大小      原因');
  for (const s of snaps) {
    const time = new Date(s.at).toLocaleString('zh-CN', { hour12: false });
    const kb = (s.totalBytes / 1024).toFixed(1) + 'KB';
    console.log(`  ${String(s.rev).padStart(3)}   ${time.padEnd(20)}  ${String(Object.keys(s.files).length).padStart(5)}   ${kb.padStart(8)}  ${s.reason}`);
  }
  const size = session.snapshots.size();
  console.log(`\n仓库: ${size.objects} 个对象，${(size.bytes / 1024).toFixed(1)} KB（内容去重）`);
  console.log(`回滚: wish restore <dir> <rev>`);
}

/** 手动创建备份 */
function snapshotCmd(dir: string, message: string): void {
  const session = Session.open(dir);
  const meta = session.snapshots.commit(message || '手动备份');
  if (!meta) {
    console.log('内容与上一个快照一致，未创建新备份（避免空版本噪声）。');
    return;
  }
  console.log(`✔ 已创建备份 rev ${meta.rev}：${meta.reason}`);
  console.log(`  ${Object.keys(meta.files).length} 个文件，${(meta.totalBytes / 1024).toFixed(1)} KB`);
}

/** 回滚到指定版本 */
function restoreCmd(dir: string, revRaw: string): void {
  const rev = Number(revRaw);
  if (!Number.isInteger(rev) || rev <= 0) {
    console.error(`版本号非法：${revRaw}`);
    process.exitCode = 2;
    return;
  }
  const session = Session.open(dir);
  const snaps = session.listSnapshots();
  const target = snaps.find((s) => s.rev === rev);
  if (!target) {
    console.error(`没有 rev ${rev} 的备份。现有：${snaps.map((s) => s.rev).join(', ') || '（无）'}`);
    process.exitCode = 1;
    return;
  }
  // 回滚前先给当前状态留一份，防止回滚本身成为不可逆操作
  const safety = session.snapshots.commit(`回滚前自动存档（目标 rev ${rev}）`);
  if (safety) console.log(`（已为当前状态创建安全备份 rev ${safety.rev}）`);

  const r = session.restoreTo(rev);
  console.log(`✔ 已回滚到 rev ${rev} — ${target.reason}`);
  console.log(`  恢复 ${r.restored} 个文件，删除 ${r.removed} 个文件`);
}

/** 定时任务管理 */
function scheduleCmd(sub: string | undefined, dir: string, rest: string[]): void {
  const sched = new Scheduler(dir);
  const flagVal = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };

  switch (sub) {
    case 'list':
    case undefined: {
      const tasks = sched.list();
      if (tasks.length === 0) {
        console.log('没有定时任务。');
        console.log('新增示例: wish schedule add <dir> price-refresh --every 30m');
        return;
      }
      console.log('定时任务:\n');
      console.log('  id                       类型            间隔    状态    上次执行              结果');
      for (const t of tasks) {
        const last = t.lastRunAt ? new Date(t.lastRunAt).toLocaleString('zh-CN', { hour12: false }) : '—';
        console.log(
          `  ${t.id.padEnd(24)} ${t.kind.padEnd(14)} ${formatInterval(t.intervalMs).padEnd(6)} ${(t.enabled ? '启用' : '停用').padEnd(6)} ${last.padEnd(20)} ${t.lastStatus ?? '—'}`,
        );
        if (t.lastSummary) console.log(`    ${' '.repeat(22)}↳ ${t.lastSummary}`);
      }
      const next = sched.nextRun();
      if (next) console.log(`\n下次执行: ${next.id} @ ${new Date(next.at).toLocaleString('zh-CN', { hour12: false })}`);
      console.log('启动调度: wish daemon <dir>');
      return;
    }
    case 'add': {
      const kind = rest[0] as TaskKind | undefined;
      if (kind !== 'price-refresh' && kind !== 'snapshot-gc') {
        console.error('kind 必须是 price-refresh 或 snapshot-gc');
        process.exitCode = 2;
        return;
      }
      const every = flagVal('every') ?? '30m';
      const intervalMs = parseInterval(every);
      const codesRaw = flagVal('codes');
      const watchlist = flagVal('watchlist');
      const task = sched.add({
        kind,
        intervalMs,
        ...(codesRaw ? { config: { codes: codesRaw.split(',') } } : watchlist ? { config: { watchlist } } : {}),
      });
      console.log(`✔ 已添加任务 ${task.id}：${task.kind} 每 ${formatInterval(task.intervalMs)}`);
      if (task.config?.codes) console.log(`  料号: ${task.config.codes.join(', ')}`);
      console.log('  启动调度: wish daemon <dir>');
      return;
    }
    case 'rm': {
      const id = rest[0];
      if (!id) {
        console.error('用法: wish schedule rm <dir> <id>');
        process.exitCode = 2;
        return;
      }
      console.log(sched.remove(id) ? `✔ 已删除 ${id}` : `没有任务 ${id}`);
      return;
    }
    case 'enable':
    case 'disable': {
      const id = rest[0];
      if (!id) {
        console.error(`用法: wish schedule ${sub} <dir> <id>`);
        process.exitCode = 2;
        return;
      }
      const ok = sched.setEnabled(id, sub === 'enable');
      console.log(ok ? `✔ ${id} 已${sub === 'enable' ? '启用' : '停用'}` : `没有任务 ${id}`);
      return;
    }
    default:
      console.error(`未知子命令：${sub}`);
      process.exitCode = 2;
  }
}

/** 内置调度器 */
async function daemonCmd(dir: string, rest: string[]): Promise<void> {
  const once = rest.includes('--once');
  const tickRaw = (() => {
    const i = rest.indexOf('--tick');
    return i >= 0 ? rest[i + 1] : undefined;
  })();

  const sched = new Scheduler(dir);
  const tasks = sched.list();
  if (tasks.length === 0) {
    console.log('没有定时任务可执行。先添加: wish schedule add <dir> price-refresh --every 30m');
    return;
  }

  if (once) {
    console.log(`▶ 执行一轮到期任务（共 ${tasks.length} 个任务）`);
    const results = await sched.runDue();
    if (results.length === 0) {
      console.log('  没有到期任务。');
      return;
    }
    for (const r of results) {
      console.log(`  ${r.status === 'ok' ? '✔' : r.status === 'partial' ? '!' : '✘'} ${r.id} — ${r.summary}`);
      if (r.status !== 'ok' && r.detail) {
        console.log(`    ${JSON.stringify(r.detail).slice(0, 300)}`);
      }
    }
    process.exitCode = results.every((r) => r.status === 'ok') ? 0 : 1;
    return;
  }

  const tickMs = tickRaw ? parseInterval(tickRaw) : 30_000;
  console.log(`▶ 调度器启动：${tasks.length} 个任务，每 ${formatInterval(tickMs)} 检查一次`);
  console.log('  Ctrl+C 停止');
  sched.start({
    tickMs,
    onResult: (r) => {
      const icon = r.status === 'ok' ? '✔' : r.status === 'partial' ? '!' : '✘';
      console.log(`${icon} [${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${r.id} — ${r.summary}`);
      if (r.detail && r.status !== 'ok') {
        const d = r.detail as { changes?: unknown[]; failed?: unknown[] };
        if (d.changes?.length) for (const c of d.changes) console.log(`    ${JSON.stringify(c)}`);
        if (d.failed?.length) for (const f of d.failed) console.log(`    ${JSON.stringify(f)}`);
      }
    },
  });
  await new Promise(() => {});
}

/** 比较两个版本 */
function diffCmd(dir: string, aRaw?: string, bRaw?: string): void {
  const session = Session.open(dir);
  const snaps = session.listSnapshots();
  if (snaps.length < 2) {
    console.log('至少需要两个备份才能比较。');
    return;
  }
  const b = bRaw ? Number(bRaw) : snaps.at(-1)!.rev;
  const a = aRaw ? Number(aRaw) : snaps.at(-2)!.rev;
  const d = session.diffSnapshots(a, b);
  console.log(`差异 rev ${a} → rev ${b}`);
  if (d.added.length === 0 && d.changed.length === 0 && d.removed.length === 0) {
    console.log('  无差异');
    return;
  }
  for (const f of d.added) console.log(`  + ${f}`);
  for (const f of d.changed) console.log(`  ~ ${f}`);
  for (const f of d.removed) console.log(`  - ${f}`);
  console.log(`\n合计：+${d.added.length} ~${d.changed.length} -${d.removed.length}`);
}

/** 一句话需求 → Spec（真模型） */
async function askCmd(request: string, dir: string): Promise<void> {
  if (!request.trim()) {
    console.error('用法: wish ask "<一句话需求>" [dir]');
    process.exitCode = 2;
    return;
  }

  let resolved;
  try {
    resolved = resolveProvider();
  } catch (err) {
    console.error(`✘ ${(err as Error).message}`);
    process.exitCode = 2;
    return;
  }
  const provider = resolved.provider;

  console.log(`▶ 凭据: ${resolved.source}`);
  console.log(`▶ 模型: ${acceptanceModelId(resolved)}`);
  console.log(`▶ 需求: ${request}`);

  const r = await wishToSpec(provider, request, {
    onAttempt: (n, errors) => console.log(`  第 ${n} 次尝试 → ${errors} 个错误`),
  });

  if (!r.ok) {
    console.error(`✘ ${r.error}`);
    for (const d of r.diagnostics.slice(0, 8)) {
      console.error(`   [${d.code}] ${d.path}: ${d.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const session = Session.openOrCreate(dir);
  session.state.spec = r.spec;
  session.save();
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'spec.json'), JSON.stringify(r.spec, null, 2), 'utf-8');

  const assumed = r.spec.metrics.filter((m) => m.assumed).length;
  console.log(`✔ 通过（${r.attempts} 次尝试）`);
  console.log(`   功能块 ${r.spec.functions.length} / 指标 ${r.spec.metrics.length} / 接口 ${r.spec.interfaces.length}`);
  console.log(`   其中 ${assumed} 个指标是推断值（需人工确认）`);
  console.log(`   已写入 ${resolve(dir, 'spec.json')}`);
}

/** 一句话需求 → Spec → 选型 → 原理图 → PCB → 校验 → 导出（完整链路） */
async function buildCmd(request: string, dir: string): Promise<void> {
  if (!request.trim()) {
    console.error('用法: wish build "<一句话需求>" [dir]');
    process.exitCode = 2;
    return;
  }

  let resolved;
  try {
    resolved = resolveProvider();
  } catch (err) {
    console.error(`✘ ${(err as Error).message}`);
    process.exitCode = 2;
    return;
  }

  console.log(`▶ 凭据: ${resolved.source}`);
  console.log(`▶ 模型: ${resolved.model}`);
  console.log(`▶ 需求: ${request}\n`);

  // 1) Spec
  console.log('[1/7] 需求 → Spec');
  const wish = await wishToSpec(resolved.provider, request, {
    onAttempt: (n, errors) => console.log(`      第 ${n} 次 → ${errors} 个错误`),
  });
  if (!wish.ok) {
    console.error(`✘ Spec 生成失败：${wish.error}`);
    for (const d of wish.diagnostics.slice(0, 6)) console.error(`   [${d.code}] ${d.path}: ${d.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`      ✔ ${wish.spec.functions.length} 功能块 / ${wish.spec.metrics.length} 指标（${wish.attempts} 次）`);

  const session = Session.openOrCreate(dir);
  session.state.spec = wish.spec;
  session.save();
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'spec.json'), JSON.stringify(wish.spec, null, 2), 'utf-8');

  // 2) 选型
  console.log('\n[2/7] Spec → 器件选型');
  const pool = loadPool();
  if (pool.length === 0) {
    console.error('✘ 器件池为空。先运行: node scripts/build-base-library.ts');
    process.exitCode = 1;
    return;
  }
  console.log(`      器件池 ${pool.length} 个（基础库 ${pool.filter((p) => p.source === 'base').length}）`);
  const arch = await planParts(resolved.provider, wish.spec, pool, {
    onAttempt: (n, e) => console.log(`      第 ${n} 次 → ${e}`),
  });
  if (!arch.ok) {
    console.error(`✘ 选型失败：${arch.error}`);
    process.exitCode = 1;
    return;
  }
  for (const c of arch.plan.choices) {
    console.log(`      ${c.functionId.padEnd(14)} ${c.lcsc.padEnd(10)} ${c.reason}`);
  }
  if (arch.plan.gaps.length) {
    console.log(`      ⚠ 缺口 ${arch.plan.gaps.length} 项：${arch.plan.gaps.slice(0, 3).join('; ')}`);
  }

  // 2.5) 配套无源件补齐（LED 限流、IC 去耦）
  const prePlaced: Array<{ refdes: string; lcsc: string; part: LocalPart }> = [];
  for (const c of arch.plan.choices) {
    const lp = readLocalPart(c.lcsc);
    if (lp) {
      prePlaced.push({ refdes: '', lcsc: c.lcsc, part: lp });
      continue;
    }
    // 本地库还没有这个件（第 3 步才会自动构建），但**也要告诉 supplement 它已存在**。
    // 否则 existing 集合里缺了它，就会重复补同类件：
    // 实测 architect 已选 220Ω 限流电阻（C22962，本地库缺），
    // supplement 又补了一个 1kΩ，板上出现两个电阻、ERC 报错。
    const pooled = pool.find((p) => p.lcsc.toUpperCase() === c.lcsc.toUpperCase());
    if (pooled?.category) {
      prePlaced.push({
        refdes: '',
        lcsc: c.lcsc,
        part: {
          lcsc: c.lcsc,
          text: '',
          symbolUuid: '',
          partId: '',
          footprintUuid: '',
          deviceUuid: '',
          title: pooled.name ?? '',
          package: pooled.package ?? '',
          pins: [],
        },
      });
    }
  }
  if (prePlaced.length > 0) {
    // 传入需求全文：分压配对规则必须确认是分压场景，否则会误伤 LED 限流电阻
    const specText = `${wish.spec.title ?? ''} ${wish.spec.requirement ?? ''} ${(wish.spec.functions ?? []).map((f) => `${f.name} ${f.description ?? ''}`).join(' ')}`;
    const sup = supplementPassives(prePlaced, pool, { specText });
    for (const s of sup.supplements) {
      // 不要因为"本地库还没这个件"就跳过——后面第 3 步会自动构建缺失器件。
      // 之前这里写 `if (!lp) continue`，结果补进来的电容全被静默丢弃，
      // 生成出来的电路只有裸 IC、VIN/VOUT 悬空，而日志里一行提示都没有。
      const inLocal = readLocalPart(s.lcsc) !== null;
      arch.plan.choices.push({
        functionId: arch.plan.choices[0]?.functionId ?? 'f-support',
        lcsc: s.lcsc,
        reason: s.role,
      });
      console.log(`      + ${s.lcsc.padEnd(10)} ${s.role}${inLocal ? '' : '（本地库缺，稍后自动构建）'}`);
    }
    for (const u of sup.unmet) console.log(`      ⚠ ${u}`);
  }

  // 3) 检查器件是否可构建（本地库优先，缺失的自动补齐）
  const codes = [...new Set(arch.plan.choices.map((c) => c.lcsc))];
  const missing = codes.filter((c) => !readLocalPart(c));
  if (missing.length > 0) {
    console.log(`\n      本地库缺少 ${missing.length} 个器件，自动构建中…`);
    const { failed } = await buildPartsTriad(missing, {
      onProgress: (done, total, r) => {
        const name = r.ok ? '✔' : '✘';
        const detail = r.ok ? `${r.pins} 引脚 / ${r.pads} 焊盘` : r.error;
        console.log(`        ${name} ${r.code} (${done}/${total}) ${detail}`);
      },
    });
    for (const f of failed) console.log(`        ⚠ ${f.code} 构建失败：${f.error}`);
  }
  const usable = codes.filter((c) => readLocalPart(c));
  if (usable.length === 0) {
    console.error('✘ 所有选中的器件都无法构建，无法生成原理图（可能是网络限流，稍后重试）');
    process.exitCode = 1;
    return;
  }

  // 4) 连线规划（模型给拓扑，工程拦冲突）
  console.log('\n[3/7] 连线规划');
  const placed: PlacedPart[] = [];
  for (const c of arch.plan.choices) {
    const lp = readLocalPart(c.lcsc);
    if (lp) placed.push({ refdes: '', lcsc: c.lcsc, part: lp, functionId: c.functionId });
  }
  // refdes 由 session 的 layout 决定，与 gen_schematic 保持一致
  const layoutMap = (session.state.design as { layout?: Record<string, { refdes: string }> } | null)?.layout ?? {};
  for (const p of placed) {
    const slot = layoutMap[p.lcsc.toUpperCase()];
    if (slot) p.refdes = slot.refdes;
  }

  // 首次运行时还没有 refdes：先跑一次只摆不连的原理图来分配编号
  const needsInit = placed.some((p) => !p.refdes);
  if (needsInit) {
    const initGen = await createRegistry().call('wish_gen_schematic', { parts: usable }, session.context());
    if (!initGen.ok) {
      console.error(`✘ 初始化摆位失败：${initGen.error.message}`);
      process.exitCode = 1;
      return;
    }
    const lm = (session.state.design as { layout?: Record<string, { refdes: string }> } | null)?.layout ?? {};
    for (const p of placed) p.refdes = lm[p.lcsc.toUpperCase()]?.refdes ?? '';
  }

  let wiringFailed = false;
  // **先用确定性拓扑模板**：LDO 稳压 / LED 限流 / 电阻分压这几类的接法本来就是固定的，
  // 没必要让 LLM 每次重新发明（它也是本流程最不稳定的一环）。
  // 模板只在能完全确定连接时命中，命中就用它的结果，未命中才走 LLM。
  const tplParts = placed.map((p) => ({
    refdes: p.refdes,
    lcsc: p.lcsc,
    part: p.part,
    functionId: p.functionId,
    category: pool.find((x) => x.lcsc.toUpperCase() === p.lcsc.toUpperCase())?.category,
  }));
  const tpl = tryTopology(tplParts);
  let wire: Awaited<ReturnType<typeof planWiring>>;
  if (tpl) {
    console.log(`      ✔ 命中确定性拓扑模板：${tpl.topology}`);
    console.log(`         ${tpl.note}`);
    wire = { ok: true, plan: { nets: tpl.nets, concerns: [] }, attempts: 0 };
  } else {
    wire = await planWiring(resolved.provider, wish.spec, placed, {
      onAttempt: (n, issues) => console.log(`      第 ${n} 次 → ${issues} 个问题`),
    });
  }
  if (!wire.ok) {
    console.log(`      ✘ 连线规划失败：${wire.error}`);
    for (const i of wire.issues.slice(0, 5)) console.log(`         ${i}`);
    // **不能静默继续**：不连线的原理图等于废板，但后面 ERC 之前只报 warning，
    // 报告看起来仍是"0 error 成功"。这里明确标记失败并让退出码非 0。
    console.log('      → 电路未连通，产物不可用（不是"通过"）。先修连线再继续。');
    wiringFailed = true;
  } else {
    console.log(`      ✔ ${wire.plan.nets.length} 个网络`);
    for (const n of wire.plan.nets.slice(0, 8)) {
      console.log(`         ${n.name.padEnd(14)} ${n.pins.join(' ')}`);
    }
    if (wire.plan.concerns.length) {
      console.log(`      ⚠ 模型不确定 ${wire.plan.concerns.length} 项：${wire.plan.concerns.slice(0, 2).join('; ')}`);
    }
  }

  // 5) 生成 → 校验 → 自修复（闭环）
  console.log('\n[5/7] 生成原理图');
  const reg = createRegistry();
  let currentNets = wire.ok ? wire.plan.nets.map((n) => ({ name: n.name, pins: n.pins })) : [];
  let wirePlan = wire.ok ? wire.plan : null;

  const genOnce = async () =>
    reg.call(
      'wish_gen_schematic',
      { parts: usable, ...(currentNets.length ? { nets: currentNets } : {}) },
      session.context(),
    );

  let gen = await genOnce();
  if (!gen.ok) {
    console.error(`✘ 生成失败：${gen.error.message}`);
    process.exitCode = 1;
    return;
  }
  const wiring0 = (gen.data as { wiring?: { wires: number; segments: number } }).wiring;
  console.log(
    `      ✔ ${gen.data.components} 器件 / ${gen.data.records} 记录${wiring0 && wiring0.wires > 0 ? ` / ${wiring0.wires} 网络 ${wiring0.segments} 段` : ''}`,
  );

  // 6) 闭环：ERC 报错 → 模型改连线 → 重新生成 → 再验
  console.log('\n[6/7] 电气检查与自修复');
  let v = await reg.call('wish_verify', { layers: ['erc'] }, session.context());
  let rounds = 0;
  while (rounds < 3 && wirePlan) {
    const ercLayer = (v.data as { layers: Array<{ id: string; status: string; diagnostics: Diagnostic[] }> }).layers.find(
      (l) => l.id === 'erc',
    );
    const repairable = ercDiagnosticsForRepair(ercLayer?.diagnostics ?? []);
    if (repairable.length === 0) break;

    rounds++;
    console.log(`      第 ${rounds} 轮：${repairable.length} 个可修复问题`);
    for (const d of repairable.slice(0, 3)) console.log(`         [${d.code}] ${d.message}`);

    const fixed = await repairWiring(resolved.provider, wish.spec, placed, wirePlan, repairable, {
      onAttempt: (n, c) => console.log(`         尝试 ${n} → ${c} 个结构问题`),
    });
    if (!fixed.ok) {
      console.log(`         ⚠ 修复失败：${fixed.error}`);
      break;
    }

    wirePlan = fixed.plan;
    currentNets = fixed.plan.nets.map((n) => ({ name: n.name, pins: n.pins }));
    gen = await genOnce();
    if (!gen.ok) {
      console.log(`         ⚠ 重新生成失败：${gen.error.message}`);
      break;
    }
    v = await reg.call('wish_verify', { layers: ['erc'] }, session.context());
  }
  if (rounds === 0) console.log('      ✔ 无需修复');

  // 7) PCB + 完整校验 + 导出
  console.log('\n[7/7] PCB、完整校验与导出');
  const pcb = await reg.call(
    'wish_gen_pcb',
    { widthMm: wish.spec.structure.boardMax?.w ?? 40, heightMm: wish.spec.structure.boardMax?.h ?? 30 },
    session.context(),
  );
  if (!pcb.ok) {
    console.error(`✘ PCB 失败：${pcb.error.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`      ✔ ${pcb.data.padCount} 焊盘 / 板 ${pcb.data.boardMm.w}×${pcb.data.boardMm.h}mm`);

  v = await reg.call('wish_verify', {}, session.context());
  for (const l of (v.data as { layers: Array<{ id: string; status: string; summary: string }> }).layers) {
    const icon = l.status === 'pass' ? '✔' : l.status === 'warn' ? '!' : l.status === 'fail' ? '✘' : '·';
    console.log(`      ${icon} ${l.id.padEnd(8)} ${l.summary}`);
  }
  const exp = await reg.call('wish_export', {}, session.context());
  if (exp.ok) {
    console.log(`\n✔ 产物: ${(exp.data as { artifacts: Array<{ path: string }> }).artifacts.map((a) => a.path).join(', ')} @ ${dir}/build/`);
  }
  console.log(`  修订: rev ${session.currentRev}${rounds > 0 ? ` | 自修复 ${rounds} 轮` : ''}`);
  // 连线失败的产物不可用：明确非零退出码，别让调用方/脚本把它当成功
  if (wiringFailed) {
    console.log('  ✘ 结论：连线失败，产物不可用');
    process.exitCode = 1;
  }
}

/** 嘉立创EDA CLI 适配（A 路径：直接驱动编辑器） */
async function lcedaCmd(sub: string | undefined, rest: string[]): Promise<void> {
  const flagVal = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };

  switch (sub) {
    case 'doctor':
    case undefined: {
      const found = locateCli(flagVal('cli'));
      if (!found.found) {
        console.log('✘ 未找到嘉立创EDA 专业版 CLI\n');
        console.log(found.error);
        console.log('\n安装后可用以下方式验证：');
        console.log('  lceda-pro --help        （国内版）');
        console.log('  easyeda-pro --help      （国际版）');
        console.log('  或设置环境变量：set LCEDA_CLI=C:\\Program Files\\lceda-pro\\lceda-pro.exe');
        process.exitCode = 2;
        return;
      }
      console.log(`✔ 找到 CLI: ${found.path}`);
      const d = await doctor({ cliPath: found.path });
      console.log(d.ok ? `  ${d.detail}` : `  ⚠ ${d.detail}`);
      const mode = await queryMode({ cliPath: found.path }).catch(() => null);
      if (mode?.ok) console.log(`  运行模式: ${JSON.stringify(mode.value ?? mode)}`);
      return;
    }

    case 'open': {
      const path = rest[0];
      if (!path) {
        console.error('用法: wish lceda open <工程路径>');
        process.exitCode = 2;
        return;
      }
      const r = await openProject(path, { cliPath: flagVal('cli') });
      console.log(r.ok ? `✔ session: ${r.sessionId}` : `✘ 打开失败：${JSON.stringify(r.raw).slice(0, 300)}`);
      if (!r.ok) process.exitCode = 1;
      return;
    }

    case 'invoke': {
      const sessionId = flagVal('session');
      const code = flagVal('code');
      const file = flagVal('file');
      if (!sessionId || (!code && !file)) {
        console.error('用法: wish lceda invoke --session <id> (--code <js> | --file <path>)');
        process.exitCode = 2;
        return;
      }
      const r = await invoke(sessionId, code ?? '', {
        cliPath: flagVal('cli'),
        ...(file ? { file } : {}),
      });
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = 1;
      return;
    }

    case 'api': {
      const kw = rest[0];
      if (!kw) {
        console.error('用法: wish lceda api <关键词>');
        process.exitCode = 2;
        return;
      }
      const r = await queryApi(kw, { cliPath: flagVal('cli') });
      console.log(JSON.stringify(r, null, 2));
      return;
    }

    case 'sessions': {
      const r = await listSessions({ cliPath: flagVal('cli') });
      console.log(JSON.stringify(r, null, 2));
      return;
    }

    default:
      console.error(`未知子命令：${sub}`);
      console.log('可用: doctor | open | invoke | api | sessions');
      process.exitCode = 2;
  }
}

/** A 路径：一句话需求 → 直接在编辑器里长出电路 */
async function aBuildCmd(request: string, rest: string[]): Promise<void> {
  if (!request.trim()) {
    console.error('用法: wish a-build "<一句话需求>" [--board BoardA] [--cli <exe>]');
    process.exitCode = 2;
    return;
  }
  const flagVal = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };

  let resolved;
  try {
    resolved = resolveProvider();
  } catch (err) {
    console.error(`✘ ${(err as Error).message}`);
    process.exitCode = 2;
    return;
  }

  const cliPath = flagVal('cli') ?? locateCli().path;
  if (!cliPath) {
    console.error('✘ 找不到嘉立创EDA CLI，先跑 wish lceda doctor');
    process.exitCode = 2;
    return;
  }

  // 挑一个已就绪的 session（新 session 里 createProject 不稳定）
  const { listSessions, invoke } = await import('./lceda/cli.ts');
  const list = await listSessions({ cliPath });
  let sessionId = '';
  for (const s of ((list.value as Array<{ sessionId: string; status: string }>) ?? []).filter(
    (x) => x.status === 'alive',
  )) {
    const st = await invoke<string>(s.sessionId, 'return await eda.dmt_Project.getReadyState();', { cliPath });
    if (st.ok && st.value === 'ready') {
      sessionId = s.sessionId;
      break;
    }
  }
  if (!sessionId) {
    const { openProject } = await import('./lceda/cli.ts');
    const opened = await openProject('', { cliPath });
    if (!opened.sessionId) {
      console.error('✘ 无法创建编辑器 session');
      process.exitCode = 2;
      return;
    }
    sessionId = opened.sessionId;
  }

  console.log(`▶ 模型: ${resolved.model}`);
  console.log(`▶ 编辑器 session: ${sessionId.slice(0, 8)}`);
  console.log(`▶ 需求: ${request}\n`);

  try {
    const r = await abuild(request, resolved.provider, {
      sessionId,
      cliPath,
      ...(flagVal('board') ? { boardName: flagVal('board')! } : {}),
      onStage: (s, d) => console.log(`[${s}] ${d}`),
    });

    console.log(`\n✔ 工程: ${r.schematicName} / ${r.pageName}`);
    console.log(`  器件 ${r.placed.length} 个：`);
    for (const p of r.placed) {
      console.log(`    ${p.designator.padEnd(6)} ${p.lcsc.padEnd(10)} ${p.device.name.slice(0, 34).padEnd(36)} ${p.pins.length} 引脚`);
    }
    if (r.skipped.length) {
      console.log(`  ⚠ 跳过 ${r.skipped.length} 个：`);
      for (const s of r.skipped) console.log(`    ${s.lcsc}: ${s.reason}`);
    }
    console.log(`  网络 ${r.nets.length} 个 / 导线 ${r.wires.length} 段`);
    for (const n of r.nets.slice(0, 8)) console.log(`    ${n.name.padEnd(16)} ${n.pins.join(' ')}`);
    for (const note of r.notes) console.log(`  ⚠ ${note}`);
  } catch (err) {
    console.error(`✘ ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

/** A 路径 Agent：模型自己编排工具，在编辑器里把电路做出来 */
async function agentCmd(goal: string, dir: string, rest: string[]): Promise<void> {
  if (!goal.trim()) {
    console.error('用法: wish agent "<目标>" [dir] [--max-steps 40] [--resume]');
    process.exitCode = 2;
    return;
  }

  if (goal === 'typec-reference') {
    await typecReferenceCmd(dir, rest);
    return;
  }
  const flagVal = (name: string): string | undefined => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };

  let resolved;
  try {
    resolved = resolveProvider();
  } catch (err) {
    console.error(`✘ ${(err as Error).message}`);
    process.exitCode = 2;
    return;
  }

  const session = Session.openOrCreate(dir);

  // 续跑：读最近一份 transcript，把"做到哪了"注入任务
  let effectiveGoal = goal;
  const resumeIdx = rest.indexOf('--resume');
  if (resumeIdx >= 0) {
    const list = TranscriptStore.list(dir);
    const last = list[list.length - 1];
    if (!last) {
      console.log('（没有历史运行，直接开始）');
    } else {
      const summary = TranscriptStore.summarizeForResume(last.file);
      if (summary) {
        effectiveGoal = `【续跑上下文】\n${summary}\n\n【本次目标】\n${goal}`;
        console.log(`▶ 续跑：上次 ${last.steps} 步（${last.ok ? '成功' : '未完成'}），从断点继续\n`);
      }
    }
  }

  // 运行历史：决策链落盘（不落盘就无法回看/审计/续跑）
  const transcript = new TranscriptStore(dir);
  transcript.start(effectiveGoal, resolved.model, dir);

  console.log(`▶ 模型: ${resolved.model}`);
  console.log(`▶ 工程: ${dir}`);
  console.log(`▶ 需求: ${goal}\n`);

  const maxSteps = Number(flagVal('max-steps') ?? 40);
  const result = await runEdaAgent(resolved.provider, session, effectiveGoal, {
    maxSteps,
    requireVerifiedFab: rest.includes('--require-fab'),
    onStep: (i, tool, ok, ms, input) => {
      const icon = ok ? '✔' : '✘';
      const arg = input === undefined ? '' : ` ${JSON.stringify(input).slice(0, 160)}`;
      console.log(`  [${String(i).padStart(2)}] ${icon} ${tool.padEnd(14)}${arg}`);
    },
    onStepRecorded: (i, tool, ok, ms, input, resultData) => {
      transcript.step(i, tool, input, ok, ms, resultData);
    },
  });

  transcript.end(result.ok, result.summary, result.failedAt);

  console.log(`\n${result.ok ? '✔' : '✘'} ${result.summary}`);
  if (!result.ok && result.failedAt) console.log(`  失败于: ${result.failedAt}`);
  console.log(`  运行历史: ${transcript.path}`);

  // 打印最后几步的工具结果，便于核对
  const tail = result.steps.slice(-3);
  for (const s of tail) {
    const payload = s.result.ok ? JSON.stringify(s.result.data).slice(0, 300) : JSON.stringify(s.result.error).slice(0, 300);
    console.log(`  · ${s.tool}: ${payload}`);
  }
  session.save();
  if (!result.ok) process.exitCode = 1;
}

/** 固定 USB-C 参考入口只接受明确列出的参数，不允许自由目标混入。 */
async function typecReferenceCmd(dir: string, flags: string[]): Promise<void> {
  const allowed = new Set(['--reference-parts', '--auto-parts', '--require-fab', '--deterministic', '--max-steps', '--goal']);
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index]!;
    if (!flag.startsWith('--')) {
      console.error(`参考入口不接受位置参数：${flag}`);
      process.exitCode = 2;
      return;
    }
    if (!allowed.has(flag)) {
      console.error(`参考入口不接受参数：${flag}`);
      process.exitCode = 2;
      return;
    }
    if (flag === '--max-steps' || flag === '--goal') {
      const raw = flags[index + 1];
      if (!raw || raw.startsWith('--')) {
        console.error(flag + ' 缺少参数');
        process.exitCode = 2;
        return;
      }
      index++;
    }
  }
  const auto = flags.includes('--auto-parts');
  const goalIndex = flags.indexOf('--goal');
  if (goalIndex >= 0 && (!auto || flags.includes('--deterministic') || flags.lastIndexOf('--goal') !== goalIndex)) {
    throw Error('--goal 仅适用于自动选型且需要模型');
  }
  if (auto === flags.includes('--reference-parts') || !flags.includes('--require-fab')) {
    console.error('Choose --auto-parts or --reference-parts and specify --require-fab');
    process.exitCode = 2;
    return;
  }

  const maxIndex = flags.indexOf('--max-steps');
  const maxSteps = maxIndex >= 0 ? Number(flags[maxIndex + 1]) : 24;
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    console.error('--max-steps 必须是正安全整数');
    process.exitCode = 2;
    return;
  }

  let resolved;
  try {
    resolved = auto || flags.includes('--deterministic') ? null : resolveProvider();
  } catch (error) {
    console.error(`✘ ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }

  try {
    const result = await runTypecReference({
      goal: goalIndex < 0 ? undefined : flags[goalIndex+1],
      dir,
      provider: resolved?.provider ?? null,
      modelId: resolved ? acceptanceModelId(resolved) : auto ? AUTO_ID : RULE_ID,
      maxSteps,
    });
    console.log(`\n${result.ok ? '✔' : '✘'} ${result.summary}`);
    for (const step of result.steps.slice(-5)) {
      const payload = step.result.ok
        ? JSON.stringify(step.result.data).slice(0, 240)
        : JSON.stringify(step.result.error).slice(0, 240);
      console.log(`  · [${step.index}] ${step.tool}: ${payload}`);
    }
    if (!result.ok) {
      if (result.failedAt) console.log(`  失败于: ${result.failedAt}`);
      process.exitCode = 1;
    }
  } catch (error) {
    if (error instanceof ReferenceSetupError) {
      console.error(`✘ [${error.code}] ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      console.error(`✘ ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

/** 查看运行历史 */
async function transcriptsCmd(dir: string): Promise<void> {
  const list = TranscriptStore.list(dir);
  if (list.length === 0) {
    console.log('（该工程还没有运行历史）');
    return;
  }
  console.log(`运行历史（${list.length} 次，${dir}）：\n`);
  for (const [i, t] of list.entries()) {
    const status = t.ok === undefined ? '· 未结束' : t.ok ? '✔ 成功' : '✘ 失败';
    const when = t.startedAt ? new Date(t.startedAt).toLocaleString('zh-CN') : '?';
    console.log(`  [${i}] ${status}  ${t.steps} 步  ${when}`);
    if (t.goal) console.log(`      ${t.goal.slice(0, 80)}`);
    console.log(`      ${t.file}\n`);
  }
}

/** 生成静态审阅台报告 */
async function reportCmd(dir: string, flags: string[]): Promise<void> {
  const { runReport, formatReportSummary } = await import('./report/index.ts');
  const flagVal = (name: string): string | undefined => {
    const i = flags.indexOf(`--${name}`);
    return i >= 0 ? flags[i + 1] : undefined;
  };
  const dataOnly = flags.includes('--data-only');

  console.log(`采集报告数据：${dir}\n`);
  const result = await runReport({
    dir,
    ...(flagVal('fab-dir') ? { fabDir: flagVal('fab-dir')! } : {}),
    ...(flagVal('shot') ? { snapshotPath: flagVal('shot')! } : {}),
    ...(flagVal('out') ? { dataOut: flagVal('out')! } : {}),
    ...(dataOnly ? { dataOnly: true } : {}),
  });
  console.log(formatReportSummary(result));
  if (result.warnings.length > 0 && !result.built && !dataOnly) process.exitCode = 1;
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'init': {
      const dir = resolve(rest[0] ?? '.');
      mkdirSync(dir, { recursive: true });
      const s = Session.create(dir);
      // 放一个最小的 Spec 模板，避免空工程无法校验
      writeFileSync(
        resolve(dir, 'spec.json'),
        JSON.stringify({ version: '0.0.0-draft', id: 'untitled', name: '未命名', summary: '' }, null, 2),
        'utf-8',
      );
      // 价格跟踪清单（工程自带，换机器也能续上）
      mkdirSync(resolve(dir, 'prices'), { recursive: true });
      writeFileSync(
        resolve(dir, 'prices', 'watchlist.json'),
        JSON.stringify(
          {
            updatedAt: new Date().toISOString(),
            note: '本工程要跟踪价格的料号。用 wish schedule add price-refresh 后，调度器按此清单刷新。',
            items: [],
          },
          null,
          2,
        ),
        'utf-8',
      );
      console.log(`✔ 已创建工程：${s.state.projectDir}`);
      console.log('  下一步: wish run <dir>');
      console.log('  跟踪价格: 编辑 prices/watchlist.json，然后 wish schedule add <dir> price-refresh --every 30m');
      break;
    }
    case 'tools':
      listTools();
      break;
    case 'run':
      await run(resolve(rest[0] ?? '.'));
      break;
    case 'status':
      status(resolve(rest[0] ?? '.'));
      break;
    case 'snapshots':
      snapshotsCmd(resolve(rest[0] ?? '.'));
      break;
    case 'snapshot': {
      const dir = resolve(rest[0] ?? '.');
      const mi = rest.indexOf('-m');
      snapshotCmd(dir, mi >= 0 ? (rest[mi + 1] ?? '') : '');
      break;
    }
    case 'restore':
      restoreCmd(resolve(rest[0] ?? '.'), rest[1] ?? '');
      break;
    case 'diff': {
      const dir = resolve(rest[0] ?? '.');
      diffCmd(dir, rest[1], rest[2]);
      break;
    }
    case 'mcp': {
      const server = new McpServer({ projectDir: resolve(rest[0] ?? '.') });
      server.serve();
      break;
    }
    case 'schedule': {
      const sub = rest[0];
      const dir = resolve(rest[1] ?? '.');
      scheduleCmd(sub, dir, rest.slice(2));
      break;
    }
    case 'capabilities': {
      console.log(JSON.stringify(buildCapabilities(), null, 2));
      break;
    }
    case 'transcripts': {
      await transcriptsCmd(resolve(rest[0] ?? '.'));
      break;
    }
    case 'report': {
      await reportCmd(resolve(rest[0] ?? '.'), rest.slice(1));
      break;
    }
    case 'agent': {
      if(rest[0]==='research'){
        const {researchCommand}=await import('./agents/research/command.ts');
        await researchCommand(rest.slice(1));
        break;
      }
      if(rest[0]==='power-review'){
        if(rest.length<2||rest.length>3) throw Error('用法: wish agent power-review <已验收目录> [规则.json]');
        const {powerReview}=await import('./agents/power-review.ts');
        console.log(JSON.stringify(await powerReview(resolve(rest[1]!),rest[2]),null,2));
        break;
      }
      if(rest[0]==='power-plan'){
        const {powerCommand}=await import('./agents/power-command.ts');
        await powerCommand(rest.slice(1));
        break;
      }
      if (rest[0]==='resume-placement') {
        if (rest.length!==2) throw Error('用法: wish agent resume-placement <目录>');
        const result = await resumePlacement(rest[1]!);
        console.log(result.summary);
        if (!result.ok) process.exitCode=1;
        break;
      }
      if (rest[0]==='reconcile') {
        if (rest.length!==2) throw Error('用法: wish agent reconcile <目录>');
        const flow=await reconcile(resolve(rest[1]!));
        console.log('已结算',flow.taskId,flow.stage,flow.nextSeq);
        break;
      }
      if (rest[0] === 'typec-reference' && !rest[1]) {
        console.error('用法: wish agent typec-reference <新目录> --reference-parts --require-fab');
        process.exitCode = 2;
        break;
      }
      await agentCmd(rest[0] ?? '', resolve(rest[1] ?? 'projects/agent-eda'), rest.slice(2));
      break;
    }
    case 'a-build': {
      await aBuildCmd(rest[0] ?? '', rest.slice(1));
      break;
    }
    case 'build': {
      await buildCmd(rest[0] ?? '', resolve(rest[1] ?? '.'));
      break;
    }
    case 'lceda': {
      await lcedaCmd(rest[0], rest.slice(1));
      break;
    }
    case 'ask': {
      await askCmd(rest[0] ?? '', resolve(rest[1] ?? '.'));
      break;
    }
    case 'daemon': {
      await daemonCmd(resolve(rest[0] ?? '.'), rest.slice(1));
      break;
    }
    default:
      usage();
      process.exitCode = cmd ? 2 : 0;
  }
}

main().catch((err) => {
  console.error(`✘ ${(err as Error).message}`);
  process.exit(2);
});
