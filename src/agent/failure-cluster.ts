/**
 * 失败模式聚类：同一个错误码反复出现，说明**策略错了**，不是参数不对。
 *
 * **为什么需要**：`consecutiveFailures` 只数「连续失败」。但实测更常见的形态是
 * 「失败一次 → 调整 → 又失败 → 再调整」，错误码全是同一个（比如都是
 * `WIRING_WOULD_BREAK_NET`），却因为中间穿插了成功调用（`eda_inspect`）
 * 而永远不会触发连续失败阈值。Agent 就这样耗到步数用完。
 *
 * 判据：最近 N 步里，同一个 code 出现 ≥ threshold 次 → 它不是偶发，是路线错。
 */

export type FailRecord = {
  tool: string;
  code: string;
};

export type FailureCluster = {
  code: string;
  /** 出现次数 */
  count: number;
  /** 涉及哪些工具 */
  tools: string[];
  /** 给模型看的强提示 */
  advice: string;
};

/**
 * 找出「反复出现」的失败码。
 *
 * @param fails     最近若干步的失败记录（按时间顺序）
 * @param threshold 同码出现多少次算「策略错」，默认 3
 */
export function clusterFailures(fails: FailRecord[], threshold = 3): FailureCluster[] {
  const byCode = new Map<string, { count: number; tools: Set<string> }>();
  for (const f of fails) {
    const cur = byCode.get(f.code) ?? { count: 0, tools: new Set<string>() };
    cur.count++;
    cur.tools.add(f.tool);
    byCode.set(f.code, cur);
  }

  const out: FailureCluster[] = [];
  for (const [code, v] of byCode) {
    if (v.count < threshold) continue;
    out.push({
      code,
      count: v.count,
      tools: [...v.tools],
      advice: adviceFor(code, v.count, [...v.tools]),
    });
  }
  // 频繁的排前面
  return out.sort((a, b) => b.count - a.count);
}

function adviceFor(code: string, count: number, tools: string[]): string {
  const toolText = tools.join('/');
  const base =
    `\`${code}\` 已经出现 ${count} 次（涉及 ${toolText}）——**这不是偶发，是你的做法本身有问题**。` +
    '继续微调参数不会好。停下当前路线，按下面选一条换掉：';

  switch (code) {
    case 'WIRING_WOULD_BREAK_NET':
      return (
        base +
        '\n  ① 只是想换器件 → 用 `eda_replace`（自动按引脚号接回原网络），不要手动 `eda_wiring`' +
        '\n  ② 确实要改拓扑 → `eda_inspect({full:true})` 抄下该网络的**全部**成员再一次性声明' +
        '\n  ③ 板上可能还有上一个工程的残留器件 → 先 `eda_remove` 它们再重连'
      );
    case 'DUPLICATE_CALL_BLOCKED':
      return (
        base +
        '\n  你一直在重发同样的调用。**立刻停止**：' +
        '\n  ① `eda_inspect({full:true})` 看真实状态' +
        '\n  ② 按上一次的 fixHint 改参数' +
        '\n  ③ 改不动就如实报告卡在哪，别再空转'
      );
    case 'PCB_UNROUTED':
      return (
        base +
        '\n  任何非零飞线都意味着板子尚未连通，不能进入制造或宣称完成：' +
        '\n  ① 先 `eda_pcb_status` 复核实际飞线数与目标 PCB' +
        '\n  ② 若确实布不通，最多按证据试一次 `eda_pcb_layout({engine:"cluster",gap:120})` 或减小线宽/间距' +
        '\n  ③ 没有改善就停止重试，报告剩余飞线并交人工补线处理'
      );
    case 'DRC_TRACE_SPACING':
    case 'DRC_CLEARANCE':
      return (
        base +
        '\n  间距问题反复出现说明器件太挤：' +
        '\n  ① 减小线宽/间距重布（`widthMil:6, clearanceMil:6`）' +
        '\n  ② 或者 `eda_pcb_layout({engine:"cluster",gap:120})` 拉开再布'
      );
    case 'COMPONENT_NOT_FOUND':
    case 'INVALID_LCSC':
      return (
        base +
        '\n  C 码本身有问题，别再试同一个：' +
        '\n  ① `eda_search` 换关键词（用规格描述而不是型号）' +
        '\n  ② 缩短关键词重搜'
      );
    default:
      return (
        base +
        '\n  ① 先看这个错误码的 playbook（错误里有 `playbook` 字段）' +
        '\n  ② 换一个**不同类**的工具推进，而不是同类换参数' +
        '\n  ③ 实在推不动就如实报告卡在哪'
      );
  }
}

/** 把聚类结果渲染成一段注入给模型的话 */
export function renderClusters(clusters: FailureCluster[]): string {
  if (clusters.length === 0) return '';
  const lines = ['⚠️ **检测到重复失败模式**：'];
  for (const c of clusters) lines.push(c.advice);
  return lines.join('\n');
}
