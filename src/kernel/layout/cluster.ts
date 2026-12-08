/**
 * 连接感知布局：按「器件之间共享多少个网络」来排位置，而不是按数量摆设。
 *
 * **为什么需要**：原来的 grid 布局按 `sqrt(器件数)` 排列，完全不看谁跟谁连。
 * 实测 Type-C 取电 + LDO 那块板：6 个器件摆成 2×3 网格，
 * 结果 16 条飞线里有 3 条怎么都布不通——因为 J1（16 脚）和 R1/R2 被隔开了，
 * 而它们共享 CC1/CC2 网络。
 *
 * 真实 PCB 布局第一原则就是「连接多的器件靠近」。这里用简化力导向做到：
 *   · 弹簧力：两器件共享 n 个网络，就有 n 根弹簧把它们往一起拉
 *   · 斥力：任意两器件靠太近就互相推开（保证不重叠）
 *   · 迭代收敛后按实际器件尺寸铺开
 *
 * 纯函数、不依赖 EDA，方便单测。
 */

export type LayoutNode = {
  /** 器件标识（位号） */
  id: string;
  /** 占位宽高（mil），用来算斥力和最终间距 */
  w: number;
  h: number;
};

export type LayoutResult = {
  /** 位号 → 相对坐标（已归一化到左上角为 0,0、y 向下为负） */
  pos: Map<string, { x: number; y: number }>;
  /** 实际用到的边界（不含 gap） */
  bbox: { w: number; h: number };
  /** 迭代次数（调试用） */
  iterations: number;
};

/** 两个器件之间共享多少个网络 */
export function sharedNetWeights(
  nets: Array<{ name: string; pins: string[] }>,
  ownerOf: (pin: string) => string,
): Map<string, number> {
  const w = new Map<string, number>();
  for (const net of nets) {
    // 这个网络涉及哪些器件（去重）
    const owners = [...new Set(net.pins.map(ownerOf).filter(Boolean))];
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        const a = owners[i]!;
        const b = owners[j]!;
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        w.set(key, (w.get(key) ?? 0) + 1);
      }
    }
  }
  return w;
}

export function weightOf(w: Map<string, number>, a: string, b: string): number {
  return w.get(a < b ? `${a}|${b}` : `${b}|${a}`) ?? 0;
}

/**
 * 力导向布局。
 *
 * @param nodes     器件及尺寸
 * @param weights   共享网络数（sharedNetWeights 的结果）
 * @param gap       器件之间的最小间隙（mil）
 * @param iterations 迭代次数，默认 200（纯计算，很快）
 */
export function clusterLayout(
  nodes: LayoutNode[],
  weights: Map<string, number>,
  gap = 60,
  iterations = 200,
): LayoutResult {
  const n = nodes.length;
  const empty: LayoutResult = {
    pos: new Map(),
    bbox: { w: 0, h: 0 },
    iterations: 0,
  };
  if (n === 0) return empty;
  if (n === 1) {
    const only = nodes[0]!;
    return {
      pos: new Map([[only.id, { x: 0, y: 0 }]]),
      bbox: { w: only.w, h: only.h },
      iterations: 0,
    };
  }

  // 初始位置：撒在一个圆上，避免所有点重合导致斥力方向不定
  const R = Math.max(200, Math.sqrt(n) * 150);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    xs.push(Math.cos(t) * R);
    ys.push(Math.sin(t) * R);
  }

  // 每对器件需要的最小中心距（各自半宽/半高 + gap）
  const needX = (i: number, j: number): number => (nodes[i]!.w + nodes[j]!.w) / 2 + gap;
  const needY = (i: number, j: number): number => (nodes[i]!.h + nodes[j]!.h) / 2 + gap;

  // 弹簧自然长度：让它略大于「刚好不重叠」的距离，这样连接强的会靠拢但不叠
  const springLen = (i: number, j: number): number => (needX(i, j) + needY(i, j)) / 2;

  const STEP = 0.08; // 步长，太大震荡、太小慢
  for (let it = 0; it < iterations; it++) {
    const fx = new Array<number>(n).fill(0);
    const fy = new Array<number>(n).fill(0);

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = xs[j]! - xs[i]!;
        let dy = ys[j]! - ys[i]!;
        let d = Math.hypot(dx, dy);
        if (d < 1e-6) {
          // 完全重合时给个确定方向，别让它随机
          dx = (j % 2 === 0 ? 1 : -1) * (1 + i * 0.1);
          dy = (j % 2 === 0 ? -1 : 1) * (1 + i * 0.1);
          d = Math.hypot(dx, dy);
        }
        const ux = dx / d;
        const uy = dy / d;

        const wgt = weightOf(weights, nodes[i]!.id, nodes[j]!.id);
        const L = springLen(i, j);

        // 弹簧力：连接越强，越要拉到自然长度 L；没连接就不管
        let f = 0;
        if (wgt > 0) {
          f += (wgt / (wgt + 1)) * (d - L) * 0.6;
        }

        // 斥力：靠得太近（任一根轴不足 need）就推开
        const overlapX = needX(i, j) - Math.abs(dx);
        const overlapY = needY(i, j) - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          // 沿「重叠更浅」的轴推开，代价小
          const push = Math.min(overlapX, overlapY) * 1.2;
          if (overlapY <= overlapX) {
            f -= (dy >= 0 ? 1 : -1) * push;
          } else {
            f -= (dx >= 0 ? 1 : -1) * push;
          }
        }

        // f 为正表示要「拉近」，为负表示「推开」
        fx[i]! += ux * f * 0.5;
        fy[i]! += uy * f * 0.5;
        fx[j]! -= ux * f * 0.5;
        fy[j]! -= uy * f * 0.5;
      }
    }

    for (let i = 0; i < n; i++) {
      xs[i]! += fx[i]! * STEP;
      ys[i]! += fy[i]! * STEP;
    }
  }

  // 力导向收敛后**必须再做一次确定性去重叠**。
  // 踩过的坑：只靠迭代里的斥力不够——弹簧力会把有连接的器件拉到重叠，
  // 实测 6 个器件排完还有 2 对压在一起。力导向适合「找出大致关系」，
  // 但要保证「不重叠」得用确定性的分离步骤。
  {
    let guard = 0;
    while (guard < 500) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const dx = xs[j]! - xs[i]!;
          const dy = ys[j]! - ys[i]!;
          const ovX = needX(i, j) - Math.abs(dx);
          const ovY = needY(i, j) - Math.abs(dy);
          if (ovX <= 0 || ovY <= 0) continue; // 不相交
          moved = true;
          // 沿重叠浅的那根轴分开，各推一半
          if (ovY <= ovX) {
            const dir = dy >= 0 ? 1 : -1;
            const push = (ovY / 2 + 0.5) * dir;
            ys[i]! -= push;
            ys[j]! += push;
          } else {
            const dir = dx >= 0 ? 1 : -1;
            const push = (ovX / 2 + 0.5) * dir;
            xs[i]! -= push;
            xs[j]! += push;
          }
        }
      }
      if (!moved) break;
      guard++;
    }
  }

  // 归一化：平移到左上角为 0,0
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const hw = nodes[i]!.w / 2;
    const hh = nodes[i]!.h / 2;
    minX = Math.min(minX, xs[i]! - hw);
    maxX = Math.max(maxX, xs[i]! + hw);
    minY = Math.min(minY, ys[i]! - hh);
    maxY = Math.max(maxY, ys[i]! + hh);
  }

  const pos = new Map<string, { x: number; y: number }>();
  for (let i = 0; i < n; i++) {
    pos.set(nodes[i]!.id, {
      x: Number((xs[i]! - minX).toFixed(2)),
      y: Number((ys[i]! - minY).toFixed(2)),
    });
  }

  return {
    pos,
    bbox: { w: Number((maxX - minX).toFixed(2)), h: Number((maxY - minY).toFixed(2)) },
    iterations,
  };
}