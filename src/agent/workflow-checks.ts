/**
 * 工作流回执的公共判据。
 *
 * 这些函数只消费已经成功返回的工具数据。字段缺失、类型不符或互相矛盾时
 * 一律保留为 unknown，不能用默认值伪造完成。
 */

export type Routing = 'complete' | 'incomplete' | 'unknown';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * 官方布线回执的完成判据。
 *
 * 正飞线优先于矛盾的 complete:true。只有明确的 0 且 complete:true
 * 才是 complete；0 但 complete:false 仍是 incomplete。
 */
export function routingState(data: unknown): Routing {
  const value = record(data);
  if (!value) return 'unknown';

  const ratlines = value.ratlinesAfter;
  const complete = value.complete;
  if (typeof ratlines === 'number' && Number.isSafeInteger(ratlines)) {
    if (ratlines > 0) return 'incomplete';
    if (ratlines === 0 && complete === true) return 'complete';
    if (ratlines === 0 && complete === false) return 'incomplete';
  }
  return 'unknown';
}

/**
 * 把飞线读取值归一为数量。
 *
 * 官方接口返回 `{items: [...]}`。只有真实数组才是已知数量；空对象、
 * 字符串、数组以外的对象和读取异常都返回 null。
 */
export function ratlineCount(result: unknown): number | null {
  const value = record(result);
  return value && Array.isArray(value.items) ? value.items.length : null;
}

/** 包装一次可能抛错的飞线读取，失败时明确返回未知。 */
export function readRatlineCount(read: () => unknown): number | null {
  try {
    return ratlineCount(read());
  } catch {
    return null;
  }
}
