/**
 * eprj3 图元 id 生成。
 *
 * 为什么不用随机 uuid：本项目的核心承诺之一是「增量改版时未受影响区域零 diff」。
 * 只有让同一个 IR 节点在每次编译时得到同一个 id，才能做到「没变的记录不追加」。
 * 因此 id 由「语义路径」确定性派生（FNV-1a 64bit -> 16 位小写十六进制），
 * 而不是 Math.random / crypto.randomUUID。
 */

/** FNV-1a 64 位（用 BigInt 实现，跨平台稳定） */
function fnv1a64(input: string): bigint {
  const PRIME = 0x100000001b3n;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * PRIME) & 0xffffffffffffffffn;
  }
  return hash;
}

/** 由语义键派生的 16 位小写十六进制 id（图元 id 用这个） */
export function stableId(key: string): string {
  const h = fnv1a64(key);
  return h.toString(16).padStart(16, '0');
}

/**
 * 由语义键派生的 **32 位**小写十六进制 uuid（文档 uuid 用这个）。
 *
 * 为什么文档 uuid 要 32 位：真实工程（专业版 4.1.x 导出）的 DOCHEAD 里
 * `uuid` 是 32 位十六进制；用 16 位时编辑器能打开工程，但**找不到被引用的符号文档**，
 * 表现为元件显示为空壳并报「符号属性有误」。
 *
 * 这里用两个不同前缀的 FNV 拼接，保证稳定且不与其他 16 位 id 混淆。
 */
export function stableUuid(key: string): string {
  const a = fnv1a64(`uuid-a/${key}`);
  const b = fnv1a64(`uuid-b/${key}`);
  return a.toString(16).padStart(16, '0') + b.toString(16).padStart(16, '0');
}

/** 语义键构造器：保证同名节点在不同文档/不同层级不会撞 id */
export const Key = {
  doc: (projectId: string, docType: string, name: string) => `${projectId}/${docType}/${name}`,
  component: (sheet: string, refdes: string) => `comp/${sheet}/${refdes}`,
  attr: (ownerId: string, key: string) => `attr/${ownerId}/${key}`,
  pin: (symbolKey: string, pinNumber: string) => `pin/${symbolKey}/${pinNumber}`,
  wire: (sheet: string, netName: string, index: number) => `wire/${sheet}/${netName}/${index}`,
  line: (ownerId: string, index: number) => `line/${ownerId}/${index}`,
  pad: (footprintKey: string, padNumber: string) => `pad/${footprintKey}/${padNumber}`,
  track: (netName: string, layer: number, index: number) => `track/${netName}/${layer}/${index}`,
  via: (netName: string, index: number) => `via/${netName}/${index}`,
} as const;

/** 文档头 client 标识：16 位小写十六进制，同一客户端应保持稳定 */
export function clientId(seed = 'lceda-wish-agent'): string {
  return stableId(`client/${seed}`);
}

/** 校验：16 位小写十六进制（格式规范对 client 的要求） */
export const HEX16 = /^[0-9a-f]{16}$/;
/** 32 位小写十六进制（文档 uuid） */
export const HEX32 = /^[0-9a-f]{32}$/;

export function assertHex16(name: string, value: string): string {
  if (!HEX16.test(value)) {
    throw new TypeError(`${name} 必须是 16 位小写十六进制，实际为 "${value}"`);
  }
  return value;
}

/** 文档 uuid 允许 16 或 32 位；16 位会被补齐成 32 位（见 DocWriter） */
export function assertUuidLike(name: string, value: string): string {
  if (!HEX16.test(value) && !HEX32.test(value)) {
    throw new TypeError(`${name} 必须是 16 或 32 位小写十六进制，实际为 "${value}"`);
  }
  return value;
}
