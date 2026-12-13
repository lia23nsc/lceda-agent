/**
 * 运行进度摘要：超步数/中途失败时，告诉调用方「做到哪了、下一步该干什么」。
 *
 * **为什么需要**：原来超步数只返回一句「超过最大步数 40，已中止」——
 * 用户不知道板子画到哪了、要不要重跑、还是接着做。而 Agent 明明已经走完十几步，
 * 那些工作全被一句话抹掉。
 *
 * 实测踩过：某次两级电路跑到 40 步被截断，其实原理图已经 ERC 通过、
 * PCB 已同步、只差最后布线——但输出让人以为什么都没做成。
 *
 * 这里按工具调用历史还原里程碑，产出人能直接看的进度。
 */

import { routingState } from './workflow-checks.ts';
import { currentFab } from './delivery.ts';

export type ProgressStep = {
  tool: string;
  ok: boolean;
  /** 工具返回的 data（可能没有） */
  data?: unknown;
};

export type ProgressReport = {
  /** 一句话进度，如「原理图完成，PCB 布到一半」 */
  headline: string;
  /** 已完成的里程碑 */
  done: string[];
  /** 还差的步骤 */
  remaining: string[];
  /** 给下一步的具体建议 */
  nextAction: string;
};

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function field(data: unknown, key: string): unknown {
  return data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
}

/**
 * 从步骤历史还原进度。纯函数，方便单测。
 */
export function summarizeProgress(steps: ProgressStep[]): ProgressReport {
  const done: string[] = [];
  const remaining: string[] = [];

  const okTools = steps.filter((s) => s.ok).map((s) => s.tool);
  const has = (t: string): boolean => okTools.includes(t);
  const last = (t: string): ProgressStep | undefined =>
    [...steps].reverse().find((s) => s.tool === t && s.ok);

  // ---- 原理图 ----
  const projectStep = last('eda_project');
  if (projectStep) {
    done.push('工程与图页已建立');
  } else {
    remaining.push('eda_project 建工程');
  }

  const placeCount = okTools.filter((t) => t === 'eda_place').length;
  if (placeCount > 0) done.push(`已放置 ${placeCount} 个器件`);
  else if (projectStep) remaining.push('eda_place 放器件');

  const wired = last('eda_wiring');
  if (wired) {
    const wires = num(field(wired.data, 'wires'));
    const single = field(wired.data, 'singlePinNets');
    const unchanged = field(wired.data, 'unchanged') === true;
    done.push(
      wired && unchanged
        ? '连线保持有效（幂等短路，未改动）'
        : `已连线${wires !== undefined ? `（${wires} 段）` : ''}`,
    );
    if (Array.isArray(single) && single.length > 0) {
      remaining.push(`处理 ${single.length} 个单引脚网络（等于没连）`);
    }
  } else if (placeCount > 0) {
    remaining.push('eda_wiring 连线');
  }

  const schReview = [...steps]
    .reverse()
    .find((s) => s.tool === 'eda_review' && s.ok && field(s.data, 'scope') !== 'pcb');
  if (schReview) {
    const v = String(field(schReview.data, 'verdict') ?? '');
    if (v === 'pass') done.push('原理图审查通过（ERC 0 error）');
    else remaining.push('按 eda_review 的 mustFix 修原理图问题');
  }

  // ---- PCB ----
  const pcbStages: Array<[string, string]> = [
    ['eda_pcb_sync', 'PCB 网络已同步'],
    ['eda_pcb_outline', '板框已画'],
    ['eda_pcb_layout', '器件已布局'],
    ['eda_pcb_pour', 'GND 已铺铜'],
    ['eda_pcb_silkscreen', '丝印已加'],
  ];
  let lastPcbIdx = -1;
  for (const [tool, label] of pcbStages) {
    if (has(tool)) {
      done.push(label);
      const order = ['eda_pcb_sync', 'eda_pcb_outline', 'eda_pcb_layout', 'eda_pcb_route',
        'eda_pcb_pour', 'eda_pcb_silkscreen'];
      lastPcbIdx = Math.max(lastPcbIdx, order.indexOf(tool));
    }
  }

  // 只接受最近一次布线尝试。较早的成功不能覆盖较新的失败或未知读数。
  const routeStep = [...steps].reverse().find((step) => step.tool === 'eda_pcb_route');
  const route = routeStep?.ok ? routingState(routeStep.data) : routeStep ? 'unknown' : undefined;
  let routingIncomplete = false;
  if (routeStep) {
    const after = num(field(routeStep.data, 'ratlinesAfter'));
    if (route === 'complete') {
      done.push('已布线');
    } else if (route === 'incomplete') {
      routingIncomplete = true;
      done.push(`布线未完成（还剩 ${after ?? '未知数量'} 条飞线）`);
    } else {
      routingIncomplete = true;
      done.push(routeStep.ok ? '布线结果未核实（飞线读数缺失或矛盾）' : '最近一次布线失败');
    }
    lastPcbIdx = Math.max(lastPcbIdx, 3);
  }

  // ---- 制造文件 ----
  const fab = currentFab(steps);
  const hadFabAttempt = steps.some((step) => step.tool === 'eda_fab');
  if (fab) {
    done.push('当前版本有通过制造闸门的文件元数据（Gerber/BOM/贴片坐标）');
  } else if (has('eda_pcb_sync')) {
    remaining.push('修复当前问题后重新 eda_fab，取得当前版本制造包');
  }

  // 还没开始的 PCB 阶段
  const remainingPcb = [
    ['eda_pcb_sync', 'PCB 网络已同步'],
    ['eda_pcb_outline', '板框已画'],
    ['eda_pcb_layout', '器件已布局'],
    ['eda_pcb_route', '布线'],
    ['eda_pcb_pour', 'GND 已铺铜'],
    ['eda_pcb_silkscreen', '丝印已加'],
  ] as const;
  for (let i = lastPcbIdx + 1; i < remainingPcb.length; i++) {
    remaining.push(`${remainingPcb[i]![0]} ${remainingPcb[i]![1]}`);
  }

  // ---- 生成 headline 与 nextAction ----
  let headline: string;
  if (fab) {
    headline = '当前制造包待文件复核';
  } else if (hadFabAttempt) {
    headline = '当前制造包已失效';
  } else if (has('eda_pcb_sync')) {
    headline = routingIncomplete ? 'PCB 布到一半' : 'PCB 进行中';
  } else if (wired) {
    headline = '原理图已连好，还没同步到 PCB';
  } else if (placeCount > 0) {
    headline = `已放 ${placeCount} 个器件，还没连线`;
  } else if (projectStep) {
    headline = '工程已建，还没放器件';
  } else {
    headline = '刚开始，还没建立工程';
  }

  let nextAction: string;
  if (fab) {
    nextAction =
      '当前制造包只通过元数据检查。交付前还要逐一复核本轮目录中的文件存在、字节数和 SHA-256，并人工核对内容';
  } else if (routingIncomplete) {
    const remainingText = num(field(routeStep?.data, 'ratlinesAfter'));
    nextAction = remainingText === undefined
      ? '先调用 eda_pcb_status 复核飞线数量；读数未知时暂停，不要继续制造流程'
      : `先排查剩余 ${remainingText} 条飞线：检查布局、冲突和官方布线回执；` +
        '连续重试没有改善或需要人工补线时停止并报告。只有 eda_pcb_status 核实为 0 飞线后，才能进入制造流程';
  } else if (hadFabAttempt) {
    nextAction = '最近一次制造包已失效或导出失败。先修复最新的设计或检查问题，再重新 eda_fab 生成当前版本制造包';
  } else if (remaining.length > 0) {
    nextAction = `下一步：${remaining[0]}`;
  } else {
    nextAction = '继续按流程推进';
  }

  return { headline, done, remaining, nextAction };
}

/** 把进度渲染成一段人能直接读的文本 */
export function renderProgress(r: ProgressReport): string {
  const lines: string[] = [`进度：${r.headline}`];
  if (r.done.length > 0) {
    lines.push('已完成：');
    for (const d of r.done) lines.push(`  · ${d}`);
  }
  if (r.remaining.length > 0) {
    lines.push('还没做：');
    for (const x of r.remaining.slice(0, 5)) lines.push(`  · ${x}`);
  }
  lines.push(`建议：${r.nextAction}`);
  return lines.join('\n');
}
