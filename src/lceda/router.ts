/**
 * PCB 单层网格布线器（A* 迷宫寻路）。
 *
 * 为什么需要它：原来的「每对飞线画 L 形」在密集区域必然交叉——
 * 3 个器件就能报 20+ 处 `TRACE_SPACING`。L 形只有两条候选路径，
 * 一旦两条都撞上障碍就没救了。A* 能在障碍之间绕行。
 *
 * 设计取舍：
 *  · **只做单层**。SMD 焊盘只在顶层，换层必须打孔，而打孔又要把焊盘引到孔上，
 *    复杂度翻倍。先把单层做到「尽量不交叉」，多层留待以后。
 *  · **8 邻域 + 转角罚分**：纯 4 邻域会产生大量直角/锯齿走线，
 *    8 邻域更接近真实布线，但要对斜走加轻微罚分抑制无意义斜线。
 *  · **障碍膨胀**：焊盘和已有走线按「间距要求 + 自身半宽」膨胀，
 *    这样路径中心线就天然满足 clearance。
 *  · **失败不硬来**：找不到路就返回 null，由调用方如实报告，不要画一条违规线充数。
 */

export type Pt = { x: number; y: number };
export type Seg = { x1: number; y1: number; x2: number; y2: number; net: string };

export type RouterInput = {
  /** 起点、终点（mil） */
  start: Pt;
  end: Pt;
  /** 本网络的名称（寻路时忽略同网络的障碍） */
  net: string;
  /** 已有走线 */
  traces: Seg[];
  /** 焊盘：矩形近似为外接矩形 */
  pads: Array<{ x: number; y: number; w: number; h: number; net: string }>;
  /** 布线区域（一般是板框 bbox，稍作外扩） */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /** 网格步长（mil），越小越精细但越慢。默认 10 */
  step?: number;
  /** 需要保持的最小间距（mil），默认 8（约 0.2mm） */
  clearance?: number;
  /** 走线线宽（mil），默认 10 */
  width?: number;
  /** 最多展开多少节点，防跑飞。默认 200k */
  maxNodes?: number;
};

export type RouterResult = {
  /** 简化后的折线点（含起点终点）；null 表示找不到路径 */
  path: Pt[] | null;
  /** 展开的节点数 */
  visited: number;
  /** 寻路耗时（ms） */
  ms: number;
  /**
   * path 为 null 时的原因。
   * · `PAD_CROSS`：网格找到了路径，但精确几何上会压到异网络焊盘（短路）
   * · 其它/undefined：确实没有通路
   * 区分它们，是因为前者应该「换层/换宽重试」，后者应该「改布局」。
   */
  reason?: string;
};

const DIRS8: Array<[number, number, number]> = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, Math.SQRT2 * 1.04],
  [1, -1, Math.SQRT2 * 1.04],
  [-1, 1, Math.SQRT2 * 1.04],
  [-1, -1, Math.SQRT2 * 1.04],
];

/** 线段是否与轴对齐矩形相交（Liang–Barsky 裁剪）。用于精确判断走线有没有压到焊盘。 */
function segIntersectsRect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, hw: number, hh: number,
): boolean {
  const minX = cx - hw, maxX = cx + hw, minY = cy - hh, maxY = cy + hh;
  const dx = bx - ax, dy = by - ay;
  let t0 = 0, t1 = 1;
  const clip = (pp: number, q: number): boolean => {
    if (Math.abs(pp) < 1e-9) return q >= 0;
    const r = q / pp;
    if (pp < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
    return true;
  };
  if (!clip(-dx, ax - minX)) return false;
  if (!clip(dx, maxX - ax)) return false;
  if (!clip(-dy, ay - minY)) return false;
  if (!clip(dy, maxY - ay)) return false;
  return t0 <= t1;
}

/** 点到线段的距离 */
function pointSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * vx + (py - y1) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

/**
 * 网格 A* 布线。
 *
 * 网格以 `bounds.minX/minY` 为原点，格心坐标 = min + (i+0.5)*step。
 * 起点终点先吸附到最近格心，若吸附后落在障碍里则向外扩一圈找可用格。
 */
export function routeOnGrid(input: RouterInput): RouterResult {
  const t0 = Date.now();
  const step = input.step ?? 10;
  // clearance 语义是**边到边**的最小间距（mil）。
  // 障碍膨胀量 = 边距 + 双方半宽 = clearance + 2*halfW = clearance + width
  // （走线和障碍的线宽相同，所以两个 halfW 合成一个 width）。
  //
  // 之前只加了一个 halfW，导致两条平行走线边到边只剩 3mil（要求 5.9mil），
  // DRC 反而从 24 涨到 171。
  const clearEdge = input.clearance ?? 8;
  const width = input.width ?? 10;
  const halfW = width / 2;
  // 障碍膨胀量 = 边距 + 双方半宽 = clearEdge + width（走线与障碍同宽，两个 halfW 合成一个 width）。
  //
  // **不要再加「离散化余量」了。** 试过 step/4 和 step/2 两种：
  // 都会让本来能绕的窄通道直接堵死（测试「遇到阻挡会绕开」失败——
  // 那道墙的通道本来就只有几 mil 余量）。网格布线在这个尺度上本来就是擦边通过。
  // 间距风险改由**布线后的精确校验**兜底报告（见 eda-route 的 spacingRisks）。
  const expand = clearEdge + width;
  const maxNodes = input.maxNodes ?? 200_000;
  const { bounds, net } = input;

  const cols = Math.max(2, Math.ceil((bounds.maxX - bounds.minX) / step));
  const rows = Math.max(2, Math.ceil((bounds.maxY - bounds.minY) / step));
  const idx = (i: number, j: number): number => j * cols + i;
  const nodeCount = cols * rows;

  if (cols * rows > 4_000_000) {
    return { path: null, visited: 0, ms: Date.now() - t0 };
  }

  // ---- 障碍栅格化 ----
  // 0 = 可走；>0 = 障碍强度（越大越避让）
  const blocked = new Uint8Array(nodeCount);

  const markRect = (cx: number, cy: number, hw: number, hh: number, netOfIt: string): void => {
    if (netOfIt && netOfIt === net) return; // 同网络不算障碍
    const i0 = Math.max(0, Math.floor((cx - hw - bounds.minX) / step));
    const i1 = Math.min(cols - 1, Math.ceil((cx + hw - bounds.minX) / step));
    const j0 = Math.max(0, Math.floor((cy - hh - bounds.minY) / step));
    const j1 = Math.min(rows - 1, Math.ceil((cy + hh - bounds.minY) / step));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) blocked[idx(i, j)] = 1;
    }
  };

  // 焊盘：外扩 expand（= 边距 + 双方半宽）
  //
  // **这里是 p.w / 2，不是 p.hw。** 调用点 (eda-route.ts) 传进来的 pads 已经
  // 把 geom 的 hw/hh 乘 2 转成了 w/h；类型声明曾经错写成 hw/hh，
  // 照着声明去改实现会把本来正确的代码改坏（踩过）。
  for (const p of input.pads) {
    markRect(p.x, p.y, p.w / 2 + expand, p.h / 2 + expand, p.net);
  }

  // 已有走线：按线段扫掠（用采样点近似，够用且简单）
  for (const t of input.traces) {
    if (t.net && t.net === net) continue;
    const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
    const samples = Math.max(1, Math.ceil(len / (step / 2)));
    for (let s = 0; s <= samples; s++) {
      const r = s / samples;
      markRect(t.x1 + (t.x2 - t.x1) * r, t.y1 + (t.y2 - t.y1) * r, expand, expand, '');
    }
  }

  // ---- 起点终点吸附 ----
  const snap = (p: Pt, allowBlocked: boolean, ownNet?: string): { i: number; j: number } | null => {
    const ci = Math.round((p.x - bounds.minX) / step - 0.5);
    const cj = Math.round((p.y - bounds.minY) / step - 0.5);
    const clampI = (v: number): number => Math.max(0, Math.min(cols - 1, v));
    const clampJ = (v: number): number => Math.max(0, Math.min(rows - 1, v));
    const base = { i: clampI(ci), j: clampJ(cj) };

    const centerOf = (i: number, j: number): Pt => ({
      x: bounds.minX + (i + 0.5) * step,
      y: bounds.minY + (j + 0.5) * step,
    });

    /**
     * **扇出（fanout）判定**：从焊盘中心连到候选格，这条线段能不能干净地出去？
     *
     * 这是 Type-C 这类细间距封装的核心问题：引脚间距 20mil，
     * 相邻焊盘把引脚围得很紧。如果只挑「最近的空格」，
     * 很可能挑到一个在**别的焊盘另一侧**的格——路径一出发就横穿邻居焊盘，
     * 后面 A* 再怎么绕都白搭。实测 CC1 就是这样压过 5 个邻居焊盘的。
     *
     * 所以：候选格除了要「不被挡」，还必须满足「焊盘中心 → 该格」不穿过异网焊盘。
     */
    const fanoutOk = (i: number, j: number): boolean => {
      // 没给 pads 时退化为原行为（保持向后兼容）
      if (!input.pads || input.pads.length === 0) return true;
      if (ownNet === undefined) return true;
      const c = centerOf(i, j);
      for (const pad of input.pads) {
        if (pad.net && pad.net === ownNet) continue; // 自己的焊盘，正常
        if (segIntersectsRect(p.x, p.y, c.x, c.y, pad.x, pad.y, pad.w / 2 + halfW, pad.h / 2 + halfW)) {
          return false;
        }
      }
      return true;
    };

    if (blocked[idx(base.i, base.j)] === 0 && fanoutOk(base.i, base.j)) return base;

    // 吸附点落在障碍里（焊盘被别的网络压住、或半格偏移进了障碍带）：
    // **先向外找最近的、且扇出干净的空格**。
    // 直接返回障碍格会导致「一步都走不出去」的死锁。
    for (let rad = 1; rad <= 16; rad++) {
      let best: { i: number; j: number } | null = null;
      let bestD = Infinity;
      for (let dj = -rad; dj <= rad; dj++) {
        for (let di = -rad; di <= rad; di++) {
          if (Math.abs(di) !== rad && Math.abs(dj) !== rad) continue;
          const i = clampI(base.i + di);
          const j = clampJ(base.j + dj);
          if (blocked[idx(i, j)] !== 0) continue;
          if (!fanoutOk(i, j)) continue; // **扇出必须干净**，否则这一圈跳过
          const d = Math.hypot(i - base.i, j - base.j);
          if (d < bestD) {
            bestD = d;
            best = { i, j };
          }
        }
      }
      if (best) return best;
    }
    return allowBlocked ? base : null;
  };

  const s0 = snap(input.start, true, input.net);
  const e0 = snap(input.end, true, input.net);
  if (!s0 || !e0) return { path: null, visited: 0, ms: Date.now() - t0 };

  // ---- A* ----
  const gScore = new Float32Array(nodeCount).fill(Infinity);
  const cameFrom = new Int32Array(nodeCount).fill(-1);
  const closed = new Uint8Array(nodeCount);
  const startIdx = idx(s0.i, s0.j);
  const goalIdx = idx(e0.i, e0.j);
  gScore[startIdx] = 0;

  const heur = (i: number, j: number): number => {
    const di = Math.abs(i - e0.i);
    const dj = Math.abs(j - e0.j);
    // 八方向的一致性启发
    return (Math.max(di, dj) + (Math.SQRT2 - 1) * Math.min(di, dj)) * step;
  };

  // 二叉堆
  const heap: Array<{ f: number; n: number }> = [{ f: heur(s0.i, s0.j), n: startIdx }];
  const push = (f: number, n: number): void => {
    heap.push({ f, n });
    let k = heap.length - 1;
    while (k > 0) {
      const parent = (k - 1) >> 1;
      if (heap[parent]!.f <= heap[k]!.f) break;
      [heap[parent], heap[k]] = [heap[k]!, heap[parent]!];
      k = parent;
    }
  };
  const pop = (): { f: number; n: number } | undefined => {
    if (heap.length === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < heap.length && heap[l]!.f < heap[m]!.f) m = l;
        if (r < heap.length && heap[r]!.f < heap[m]!.f) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k]!, heap[m]!];
        k = m;
      }
    }
    return top;
  };

  let visited = 0;
  let found = false;

  while (heap.length > 0 && visited < maxNodes) {
    const cur = pop()!;
    const n = cur.n;
    if (closed[n]) continue;
    closed[n] = 1;
    visited++;
    if (n === goalIdx) {
      found = true;
      break;
    }
    const ci = n % cols;
    const cj = (n - ci) / cols;

    for (const [di, dj, cost] of DIRS8) {
      const ni = ci + di;
      const nj = cj + dj;
      if (ni < 0 || ni >= cols || nj < 0 || nj >= rows) continue;
      const nn = idx(ni, nj);
      // 终点格允许落在障碍里（它本身就在焊盘上）
      if (nn !== goalIdx && nn !== startIdx && blocked[nn] !== 0) {
        // 起点/终点被障碍包住时（焊盘被别的网络压住、或吸附偏移进了障碍带），
        // 允许**逃逸一步**：只从 start/goal 出发的那一步放行，并加罚分。
        // 不放行的话会出现「明明就在旁边却完全走不出去」的死锁。
        const escaping = n === startIdx || n === goalIdx;
        if (!escaping) continue;
      }
      // 斜走时禁止「切角」：两个正交邻居都得通
      if (di !== 0 && dj !== 0) {
        if (blocked[idx(ci + di, cj)] !== 0 || blocked[idx(ci, cj + dj)] !== 0) continue;
      }
      const tentative = gScore[n]! + cost * step;
      if (tentative < gScore[nn]!) {
        gScore[nn] = tentative;
        cameFrom[nn] = n;
        push(tentative + heur(ni, nj), nn);
      }
    }
  }

  if (!found) return { path: null, visited, ms: Date.now() - t0 };

  // ---- 回溯 ----
  const raw: Pt[] = [];
  let c = goalIdx;
  let guard = 0;
  while (c !== -1 && guard++ < nodeCount) {
    const ci = c % cols;
    const cj = (c - ci) / cols;
    raw.push({ x: bounds.minX + (ci + 0.5) * step, y: bounds.minY + (cj + 0.5) * step });
    if (c === startIdx) break;
    c = cameFrom[c]!;
  }
  raw.reverse();

  // 首尾要接到真实引脚坐标上，但**不能直接替换**。
  //
  // 踩过的坑：直接 `raw[0] = input.start` 会让路径的第一段变成
  // 「焊盘中心 → 第一个网格点」这条斜线，而它**绕过了障碍检查**
  // （障碍检查是在 simplifyPathSafe 里按网格做的，这条斜线插在网格点之外）。
  // 实测结果：GND 的斜线从焊盘中心 (310.322,-257.106) 出发，
  // 恰好穿过 VBUS_5V 的垂线 (x=310.450)，DRC 报「走线间距 0.13mil」——
  // 制造出来就是短路。
  //
  // 正确做法：**保留网格点**，在首尾各补一个真实坐标点，
  // 让路径变成「焊盘中心 → 网格点 → … → 网格点 → 焊盘中心」。
  // 补出来的那两小段都在焊盘内部（长度 ≤ 半格），不会压到别的网络。
  const onGrid = raw.length > 0;
  if (onGrid) {
    const first = raw[0]!;
    const last = raw[raw.length - 1]!;
    const near = (a: { x: number; y: number }, b: { x: number; y: number }): boolean =>
      Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
    // 只有焊盘中心确实偏离网格点时才补——重合就什么都不做，避免零长度段
    if (!near(first, input.start)) raw.unshift({ x: input.start.x, y: input.start.y });
    if (!near(last, input.end)) raw.push({ x: input.end.x, y: input.end.y });
  }

  // **补出来的首尾短接段必须做障碍校验，穿障就判失败。**
  //
  // 这是「换层永远不触发」的根因：引脚被邻脚的障碍带包住时，
  // 从焊盘中心连到最近网格点的那一小段必然穿过别人的障碍，
  // 但之前没校验 → A* 认为找到了路径 → 第一轮全部"成功" →
  // 双面板的失败项列表永远是空的 → 永远不会换层 → 画出穿越线短路。
  //
  // 判失败后，上层（eda_pcb_route）会把它交给下一层重试。
  const cellOfEarly = (x: number, y: number): { i: number; j: number } => ({
    i: Math.max(0, Math.min(cols - 1, Math.floor((x - bounds.minX) / step))),
    j: Math.max(0, Math.min(rows - 1, Math.floor((y - bounds.minY) / step))),
  });
  const segHitsEarly = (x1: number, y1: number, x2: number, y2: number): boolean => {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const n = Math.max(1, Math.ceil(len / (step / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const { i, j } = cellOfEarly(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
      if (blocked[idx(i, j)] !== 0) return true;
    }
    return false;
  };
  for (let k = 0; k + 1 < raw.length; k++) {
    const a = raw[k]!;
    const b = raw[k + 1]!;
    if (segHitsEarly(a.x, a.y, b.x, b.y)) {
      // 起点/终点本身就在障碍里时，第一段/最后一段必然命中——
      // 那种情况允许（线必须从引脚出发），只拦「中间段穿障」和
      // 「短接段走到别人焊盘里去」。
      const isEndSeg = k === 0 || k === raw.length - 2;
      if (!isEndSeg) return { path: null, visited, ms: Date.now() - t0 };
      // 端点段：只有在连到网格点后、下一段仍在障碍里才算死局
      const next = raw[k + 2];
      const prev = raw[k - 1];
      const neighbor = k === 0 ? next : prev;
      if (neighbor && segHitsEarly(b.x, b.y, neighbor.x, neighbor.y)) {
        return { path: null, visited, ms: Date.now() - t0 };
      }
    }
  }

  // 简化时必须带障碍校验：直线不能穿过障碍，否则会与别的网络重叠
  const obstacles = blocked;
  const cellOf = (x: number, y: number): { i: number; j: number } => ({
    i: Math.max(0, Math.min(cols - 1, Math.floor((x - bounds.minX) / step))),
    j: Math.max(0, Math.min(rows - 1, Math.floor((y - bounds.minY) / step))),
  });
  const segHitsObstacle = (x1: number, y1: number, x2: number, y2: number): boolean => {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const n = Math.max(1, Math.ceil(len / (step / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const { i, j } = cellOf(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
      if (obstacles[idx(i, j)] !== 0) return true;
    }
    return false;
  };
  const path = simplifyPathSafe(raw, segHitsObstacle);

  // **最后一道关：用精确几何复核「这条路径有没有压到异网络焊盘」。**
  //
  // 网格 A* 只能保证**网格点**不在障碍里，两点之间的直线插值仍可能穿过焊盘本体。
  // 实测（Type-C，引脚间距 20mil）：CC1 的路径一路擦着 5 个邻居焊盘走，
  // 网格点全部合法，精确几何上却全是短路。
  //
  // 与其把这种路径画出去让 DRC 事后报错（Agent 会以为布线成功了），
  // **不如在这里如实判定失败**，让上层换层/换宽重试。
  // 项目原则：宁可如实失败，不画已知短路的线。
  if (path && path.length >= 2) {
    const clr = input.clearance ?? 8;
    let crossesPad = false;
    for (let i = 0; i + 1 < path.length && !crossesPad; i++) {
      const a = path[i]!;
      const b = path[i + 1]!;
      for (const pad of input.pads) {
        if (pad.net && pad.net === input.net) continue; // 自己的焊盘是起点，正常
        // **口径必须和 DRC 一致：线到焊盘边缘的距离 >= clearance。**
        //
        // 原来只判「线碰到焊盘」（焊盘半宽 + 线半宽），比 DRC 宽松：
        // 线离焊盘边缘 3mil 时 router 认为合法（没碰到），DRC 却按
        // 「间距 < 5.9mil」报 DRC_PAD_TRACE。
        // 实测就是这样：同一套代码连跑两次，一次 PAD 0 / 一次 PAD 5 —— 
        // 差别只在细线重试是否被触发（细线自然离得远些），并不是真的修好了。
        //
        // 现在把 clearance 也算进去，让 router 和 DRC 用同一把尺子。
        if (
          segIntersectsRect(
            a.x, a.y, b.x, b.y,
            pad.x, pad.y,
            pad.w / 2 + halfW + clr,
            pad.h / 2 + halfW + clr,
          )
        ) {
          crossesPad = true;
          break;
        }
      }
    }
    if (crossesPad) {
      return { path: null, visited, ms: Date.now() - t0, reason: 'PAD_CROSS' };
    }
  }

  return { path, visited, ms: Date.now() - t0 };
}

/** 去掉共线中间点，减少图元数量 */
export function simplifyPath(path: Pt[]): Pt[] {
  if (path.length <= 2) return path;
  const out: Pt[] = [path[0]!];
  for (let i = 1; i < path.length - 1; i++) {
    const a = out[out.length - 1]!;
    const b = path[i]!;
    const c = path[i + 1]!;
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross) > 0.5) out.push(b); // 非共线，保留
  }
  out.push(path[path.length - 1]!);
  return out;
}

/**
 * 在保留障碍约束的前提下简化路径。
 *
 * **为什么不能直接用 simplifyPath**：它只判断共线性，
 * 把「绕障碍的锯齿」拉成一条直线时，直线会**穿过障碍**——
 * 这就是 A* 明明找到了绕行路径、DRC 却报一大堆「间距 0.000mm」的原因
 * （拉直后的线与其他网络的走线/焊盘重叠）。
 *
 * 做法：贪心「最远可达点」——从当前点出发，找能直连且不碰障碍的最远点，
 * 连上去；到不了就退回上一个可连的点。
 */
export function simplifyPathSafe(
  path: Pt[],
  obstacle: (x1: number, y1: number, x2: number, y2: number) => boolean,
): Pt[] {
  if (path.length <= 2) return path;
  const out: Pt[] = [path[0]!];
  let i = 0;
  while (i < path.length - 1) {
    let j = path.length - 1;
    // 从最远点往回找第一个「直连不碰障碍」的点
    for (; j > i + 1; j--) {
      if (!obstacle(path[i]!.x, path[i]!.y, path[j]!.x, path[j]!.y)) break;
    }
    out.push(path[j]!);
    i = j;
  }
  return out;
}

/** 折线转线段列表 */
export function pathToSegs(path: Pt[], net: string): Seg[] {
  const out: Seg[] = [];
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, net });
  }
  return out;
}

/** 折线总长度（mil） */
export function pathLength(path: Pt[]): number {
  let sum = 0;
  for (let i = 0; i + 1 < path.length; i++) {
    sum += Math.hypot(path[i + 1]!.x - path[i]!.x, path[i + 1]!.y - path[i]!.y);
  }
  return sum;
}