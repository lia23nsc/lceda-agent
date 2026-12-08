/**
 * 截图返回值的「图面健康度」推断。
 *
 * **为什么放在 snapshot**：Agent 拿到 PNG 后没有任何结构化依据判断「这张图能不能用」，
 * 只能靠 `canvasPart / canvasNetFlags / canvasVisibleAttrs` 三个裸数字自己猜。
 * 而实测最容易翻车的几种状态，**光看这三个数字就能发现**，不需要额外调接口：
 *
 *   · 画布上有器件、却一条线都没有（连线全失败了）
 *   · 有走线、却没有任何网络标签/电源符号（网络名丢了，图不可读）
 *   · 可见属性远多于器件数（属性没隐藏，画面糊成一团）
 *   · 同一个网络放了多个电源符号/标签（重复标注）
 *
 * 几何类的检查（走线穿体、标签重叠、主干过长）不在这里做——
 * 那些需要完整布局数据，由 `eda_review` / `eda_wiring` 负责。
 */

export type CanvasCounts = {
  /** 图上真实存在的器件数 */
  part: number;
  /** 电源符号 + 网络标签数 */
  netFlags: number;
  /** 走线段数 */
  wires: number;
  /** 可见属性数 */
  visibleAttrs: number;
  /** 每个网络名对应的符号数 */
  flagNames: Record<string, number>;
};

export type CanvasHealth = {
  verdict: 'ok' | 'suspicious';
  /** 发现的问题（空数组表示没看出异常） */
  issues: string[];
  /** 给模型的一句话判断 */
  summary: string;
};

export function auditCanvas(c: CanvasCounts): CanvasHealth {
  const issues: string[] = [];

  if (c.part === 0) {
    issues.push('画布上**一个器件都没有** —— 要么还没放，要么被 clearPage 清掉了');
  }

  if (c.part > 0 && c.wires === 0) {
    issues.push(
      `有 ${c.part} 个器件但**一条走线都没有** —— 连线那一步没成功，` +
        '这种图不能交付（检查 eda_wiring 的返回）',
    );
  }

  if (c.wires > 0 && c.netFlags === 0) {
    issues.push(
      `有 ${c.wires} 段走线但**没有任何网络标签或电源符号** —— 网络名丢了，图没法看`,
    );
  }

  // 属性爆炸：每个器件平均超过 6 个可见属性，且总数超过 24。
  //
  // **阈值的由来**：一个器件正常会显示「位号 + 值 + 封装 + 型号」4 个左右，
  // 有些库还会把引脚名带出来。所以 4 个/件是正常上限附近，6 个/件才是异常。
  // 另外加绝对下限 24：3 个器件时 part*6=18 太低，
  // 实测正常连线后就有 17 个可见属性（3 器件 / 位号+值+封装+型号），不该报。
  const attrLimit = Math.max(24, c.part * 6);
  if (c.part > 0 && c.visibleAttrs > attrLimit) {
    issues.push(
      `可见属性 ${c.visibleAttrs} 个，平均每个器件 ${(c.visibleAttrs / c.part).toFixed(1)} 个 —— 画面会很乱，` +
        '通常是有属性没隐藏',
    );
  }

  // 重复标注：同一个网络出现多个符号
  const dup = Object.entries(c.flagNames).filter(([, n]) => n > 1);
  if (dup.length > 0) {
    issues.push(
      `这些网络放了多个标签/符号：${dup.map(([n, k]) => `${n}×${k}`).join('、')} ——` +
        '同一个网络只需一个（重复标注既乱又可能被判成同名网络冲突）',
    );
  }

  const verdict: CanvasHealth['verdict'] = issues.length > 0 ? 'suspicious' : 'ok';
  const summary =
    issues.length === 0
      ? `图面看着正常（${c.part} 器件 / ${c.wires} 走线 / ${c.netFlags} 标签）`
      : `图面有 ${issues.length} 处可疑，先处理再交付`;

  return { verdict, issues, summary };
}