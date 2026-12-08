/**
 * 审查结果归组：把 `mustFix` 平铺列表变成「按问题类型分组 + 跨轮次对比」。
 *
 * **为什么需要**：`eda_review` 原来只给一个平铺的 `mustFix` 数组，
 * Agent 只能逐条修。但实测真正卡人的是两种情况：
 *
 *  ① **主要矛盾**：8 条问题里 6 条都是 `DRC_TRACE_SPACING`——
 *     该做的是「把器件拉开/减小线宽」这一件事，而不是逐条挪走线。
 *  ② **修了没修好**：上一轮 review 有 3 条 `PCB_UNROUTED`，
 *     这一轮还是有 3 条——说明上一轮的修法无效，继续同样思路只是烧步数。
 *
 * 这两条都属于「Agent 自己看不出、但决定了它会不会原地打转」的信息。
 */

export type FixItem = {
  area: string;
  code: string;
  message: string;
  fixHint?: string;
};

export type CodeGroup = {
  code: string;
  count: number;
  area: string;
  /** 该类的出路（取组内第一条 fixHint，通常同类一样） */
  fixHint?: string;
  /** 一条代表性消息 */
  sample: string;
};

export type ReviewAnalysis = {
  total: number;
  /** 按数量降序分组 */
  groups: CodeGroup[];
  /** 数量占比 >= 50% 且 >= 3 条的那一类（主要矛盾） */
  dominant?: CodeGroup;
  /** 上一轮就有、这一轮还在的 code（修了没修好） */
  persistent: Array<{ code: string; rounds: number; count: number }>;
  /** 已经消失的 code（修好了） */
  resolved: string[];
  /** 给模型的一句话判断 */
  advice: string;
};

/**
 * 按 code 分组。
 */
export function groupFixes(items: FixItem[]): CodeGroup[] {
  const map = new Map<string, { count: number; area: string; fixHint?: string; sample: string }>();
  for (const it of items) {
    const cur = map.get(it.code);
    if (cur) {
      cur.count++;
      if (!cur.fixHint && it.fixHint) cur.fixHint = it.fixHint;
    } else {
      map.set(it.code, {
        count: 1,
        area: it.area,
        ...(it.fixHint ? { fixHint: it.fixHint } : {}),
        sample: it.message,
      });
    }
  }
  return [...map.entries()]
    .map(([code, v]) => ({ code, count: v.count, area: v.area, ...(v.fixHint ? { fixHint: v.fixHint } : {}), sample: v.sample }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/**
 * 完整分析：分组 + 与上一轮对比。
 *
 * @param items    本轮 mustFix
 * @param previous 上一轮的 code 列表（用于判断「修了没修好」）
 * @param rounds   每个 code 已经连续出现几轮（由调用方维护）
 */
export function analyzeReview(
  items: FixItem[],
  previous: string[] = [],
  rounds: Record<string, number> = {},
): ReviewAnalysis {
  const groups = groupFixes(items);
  const prevSet = new Set(previous);
  const curSet = new Set(groups.map((g) => g.code));

  const persistent = groups
    .filter((g) => prevSet.has(g.code))
    .map((g) => ({ code: g.code, rounds: (rounds[g.code] ?? 1) + 1, count: g.count }))
    .sort((a, b) => b.rounds - a.rounds || b.count - a.count);

  const resolved = [...prevSet].filter((c) => !curSet.has(c));

  // 主要矛盾：占比过半且至少 3 条
  const total = items.length;
  const dominant =
    total >= 3 ? groups.find((g) => g.count >= 3 && g.count / total >= 0.5) : undefined;

  // ---- 生成判断 ----
  const bits: string[] = [];
  if (total === 0) {
    bits.push('没有问题，可以继续下一步');
  } else {
    bits.push(`共 ${total} 项，${groups.length} 类`);

    if (persistent.length > 0) {
      const worst = persistent[0]!;
      bits.push(
        `**${worst.code} 已经连续 ${worst.rounds} 轮没修掉**（本轮仍有 ${worst.count} 条）——` +
          '上一轮的修法无效，继续同样思路只会烧步数。换方向：' +
          (groups.find((g) => g.code === worst.code)?.fixHint ?? '看该问题的 playbook'),
      );
    }
    if (dominant) {
      bits.push(
        `**主要矛盾是 ${dominant.code}**（${dominant.count}/${total} 条）——` +
          '这一类的根因通常只有一个，解决它比逐条修更省步数。' +
          (dominant.fixHint ? `出路：${dominant.fixHint}` : ''),
      );
    }
    if (resolved.length > 0) {
      bits.push(`已修掉：${resolved.join('、')}`);
    }
  }

  return {
    total,
    groups,
    ...(dominant ? { dominant } : {}),
    persistent,
    resolved,
    advice: bits.join('；'),
  };
}

/** 从分析结果推出下一轮的 rounds 计数（供调用方存回 session） */
export function nextRounds(
  analysis: ReviewAnalysis,
  rounds: Record<string, number> = {},
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of analysis.groups) {
    // 本轮还在 → 轮次 +1；上一轮没有的 → 从 1 开始
    out[g.code] = analysis.persistent.some((p) => p.code === g.code)
      ? (rounds[g.code] ?? 1) + 1
      : 1;
  }
  return out;
}