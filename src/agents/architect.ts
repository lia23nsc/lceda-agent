/**
 * architect：把 Spec 的功能块翻译成「要哪些器件」。
 *
 * 这是 agent 的第二处智能。它的输入是 Spec + **本地器件池摘要**，
 * 输出是一组 C 码 + 选它的理由。工程侧负责验证这些 C 码真实存在——
 * 模型只做选择，不做事实。
 *
 * 为什么要给候选池摘要而不是让它自由发挥：
 *  · 模型对具体料号没有可靠的记忆力，自由输出会编出不存在的 C 码；
 *  · 给它"看得见的可选项"，选择范围收敛到真实存在的器件上。
 */

import type { LlmProvider } from '../agent/types.ts';
import type { ProductSpec } from '../ir/spec.ts';
import type { PooledPart } from '../lib/partlib/part-pool.ts';
import { buildPoolDigest } from '../lib/partlib/part-pool.ts';
import { filterByCategory } from '../lib/partlib/base-lib.ts';

export type PartChoice = {
  /** 对应 Spec 里的功能块 id */
  functionId: string;
  /** C 码 */
  lcsc: string;
  /** 选它的理由（一句话） */
  reason: string;
  /** 关键参数（模型认为重要的） */
  keyParams?: Record<string, string>;
};

export type PartPlan = {
  choices: PartChoice[];
  /** 模型主动提出的缺口（基础库没有、需要扩展库或人工确认） */
  gaps: string[];
};

export type ArchitectResult =
  | { ok: true; plan: PartPlan; attempts: number }
  | { ok: false; attempts: number; error: string; raw: string };

/**
 * blockKind → 候选类别的**关键词**（不是精确名）。
 *
 * 踩过的坑：这里一开始写的是官方分类全名
 * （`'Voltage Regulators - Linear'`），但 `loadPool()` 返回的 `category`
 * 是我们自己的**简化名**（`ldo` / `dcdc` / `mcu` / `resistor` …），
 * 两边对不上 → 候选永远是空 → 模型只能报「缺口」，一个件都选不出来。
 *
 * 所以改用关键词包含匹配，并且同时覆盖官方全名和简化名两种写法。
 */
const BLOCK_KEYWORDS: Record<string, string[]> = {
  // 不用裸 'linear' / 'regulator'：前者会命中品牌名 "MaxLinear"（把 RS485 收发器
  // SP3485 也拉进来），后者太泛。用 'ldo' + 'voltage regulator' 更准。
  power_ldo: ['ldo', 'voltage regulator', 'low dropout'],
  power_dcdc: ['dcdc', 'dc-dc', 'converter', 'buck', 'boost', 'switching regulator'],
  mcu: ['mcu', 'microcontroller', '单片机'],
  usb: ['usb', 'type-c', 'connector'],
  led_indicator: ['led', 'indication'],
  button: ['switch', 'tactile', 'button'],
  sensor: ['sensor', '传感器'],
  radio: ['rf', 'radio', 'wireless', 'ble', 'wifi'],
  level_shift: ['logic ic', 'level shift', 'level translator'],
  esd_protection: ['tvs', 'esd', 'surge'],
  power_battery: ['battery', '电池', 'charger', 'charging'],
  crystal: ['crystal', 'oscillator', '晶振'],
  resistor: ['resistor', '电阻'],
  capacitor: ['capacitor', '电容', 'mlcc'],
  other: [],
};

/** 旧的官方分类映射，保留作为补充（池若用官方名也能命中） */
const BLOCK_TO_CATEGORY: Record<string, string[]> = {
  power_ldo: ['Voltage Regulators - Linear'],
  power_dcdc: ['DC DC Converters', 'Voltage Regulators - DC DC'],
  usb: ['USB', 'Connectors'],
  led_indicator: ['LED'],
  button: ['Switches', 'Tactile'],
  sensor: ['Sensors'],
  radio: ['RF'],
  level_shift: ['Logic'],
  esd_protection: ['TVS', 'ESD'],
  power_battery: ['Battery'],
};

/** 判断某个器件是否属于某功能块 */
function matchesBlock(p: PooledPart, blockKind: string): boolean {
  const cat = (p.category ?? '').toLowerCase();
  const hay = `${cat} ${(p.model ?? '').toLowerCase()} ${(p.name ?? '').toLowerCase()}`;

  const kws = BLOCK_KEYWORDS[blockKind] ?? [];
  if (kws.some((k) => hay.includes(k))) return true;

  const cats = BLOCK_TO_CATEGORY[blockKind] ?? [];
  if (cats.some((c) => cat.includes(c.toLowerCase()))) return true;

  return false;
}

/** 把基础库压成一段紧凑的候选摘要（给模型看） */
export function buildCandidateDigest(lib: BaseLibrary, maxPerCategory = 6): string {
  const byCat = new Map<string, BasePart[]>();
  for (const p of lib.parts) {
    const arr = byCat.get(p.category) ?? [];
    if (arr.length < maxPerCategory) arr.push(p);
    byCat.set(p.category, arr);
  }
  const lines: string[] = [];
  for (const [cat, parts] of [...byCat.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const items = parts.map((p) => `${p.lcsc}(${p.package}/${p.name.slice(0, 18)})`).join(' ');
    lines.push(`- ${cat}（共 ${lib.parts.filter((x) => x.category === cat).length} 个）: ${items}`);
  }
  return lines.join('\n');
}

/** 为每个功能块列出基础库里的候选 C 码 */
export function candidatesForBlock(lib: BaseLibrary, blockKind: string): BasePart[] {
  const cats = BLOCK_TO_CATEGORY[blockKind] ?? [];
  const kws = BLOCK_KEYWORDS[blockKind] ?? [];
  const out: BasePart[] = [];
  for (const c of cats) out.push(...filterByCategory(lib, c));
  if (out.length === 0 && kws.length > 0) {
    // 回退：按关键词在 category/name 上匹配（池用简化分类名时走这条）
    for (const p of lib.parts) {
      const hay = `${p.category} ${p.name}`.toLowerCase();
      if (kws.some((k) => hay.includes(k))) out.push(p);
    }
  }
  return out;
}

const SYSTEM_PROMPT = `你是硬件选型工程师。给定产品规格与一份**真实存在的基础库器件清单**，为每个功能块挑一个器件。

输出严格 JSON：
{
  "choices": [{ "functionId": "f-xxx", "lcsc": "C1234", "reason": "为什么选它（≤30字）", "keyParams": {"参数名":"值"} }],
  "gaps": ["基础库里没有、需要扩展库或人工确认的缺口"]
}

硬规则：
1. lcsc 必须**从给定清单里原样复制**，不允许自己编造 C 码。
2. 一个功能块最多一个 choice；没有合适器件就写进 gaps，不要硬凑。
2b. **只能从该功能块自己列出的候选里挑**。例如 power_ldo 只能选稳压器，
    不要选电压检测器、基准源、DC-DC 模块——功能不对整条电路就废了。
3. reason 要具体（如"5V→3.3V，150mA 够用且库存 4 万"），不要写"合适"这种空话。
4. 只输出 JSON，不要 markdown 标记。`;

export type ArchitectOptions = {
  maxAttempts?: number;
  onAttempt?: (n: number, error: string) => void;
};

/**
 * 按功能块列出候选器件（只给该块该看的类别）。
 *
 * **为什么必须这么做**：之前把整个 402 个器件的池子全丢给模型，
 * 结果「5V→3.3V LDO」被选成了 **XC61（电压检测 IC）**——它在池里、模型看着也像"电压相关"，
 * 但功能完全不对，选完电路连不起来（三个引脚全悬空，自修复三轮也没救回来）。
 *
 * 选型正确性不能靠模型自觉，要在**输入侧就限死范围**：
 * power_ldo 只能看到 'Voltage Regulators - Linear'，看不到检测器、DC-DC、基准源。
 */
export function candidatesByFunction(
  pool: PooledPart[],
  functions: Array<{ id: string; blockKind: string; name: string; description: string }>,
  maxPerBlock = 10,
): { digest: string; allowedByFunction: Map<string, Set<string>> } {
  const allowedByFunction = new Map<string, Set<string>>();
  const lines: string[] = [];

  for (const f of functions) {
    const matched = pool.filter((p) => matchesBlock(p, f.blockKind));

    // 按库存降序，优先给模型看得懂、买得到的
    const picked = [...matched].sort((a, b) => b.stock - a.stock).slice(0, maxPerBlock);
    allowedByFunction.set(f.id, new Set(picked.map((p) => p.lcsc.toUpperCase())));

    lines.push(`### ${f.id} [${f.blockKind}] ${f.name}`);
    lines.push(`用途：${f.description}`);
    if (picked.length === 0) {
      lines.push('候选：（该类别在器件池里没有可用件 → 请写进 gaps，不要硬凑）');
    } else {
      const items = picked
        .map((p) => `${p.lcsc}(${p.package}/${(p.model || p.name).slice(0, 22)}/库存${p.stock})`)
        .join(' ');
      lines.push(`候选（共 ${matched.length}，列 ${picked.length} 个）：${items}`);
    }
    lines.push('');
  }

  return { digest: lines.join('\n'), allowedByFunction };
}

/** 校验模型给出的 C 码是否真的在候选池里 */
export function validateChoices(
  plan: unknown,
  spec: ProductSpec,
  allowed: Set<string>,
  /** 功能块 → 该块自己的候选 C 码；给了就按块收窄（防止选到跨类器件） */
  allowedByFunction?: Map<string, Set<string>>,
): { plan: PartPlan | null; errors: string[] } {
  const errors: string[] = [];
  if (!plan || typeof plan !== 'object') return { plan: null, errors: ['输出不是对象'] };
  const p = plan as { choices?: unknown; gaps?: unknown };
  if (!Array.isArray(p.choices)) return { plan: null, errors: ['缺少 choices 数组'] };

  const fnIds = new Set(spec.functions.map((f) => f.id));
  const choices: PartChoice[] = [];
  for (const [i, c] of p.choices.entries()) {
    if (!c || typeof c !== 'object') {
      errors.push(`choices[${i}] 不是对象`);
      continue;
    }
    const rec = c as Record<string, unknown>;
    const functionId = String(rec.functionId ?? '');
    const lcsc = String(rec.lcsc ?? '').toUpperCase();
    if (!fnIds.has(functionId)) errors.push(`choices[${i}].functionId "${functionId}" 不在 Spec 的功能块里`);
    if (!/^C\d+$/.test(lcsc)) errors.push(`choices[${i}].lcsc "${lcsc}" 不是合法 C 码`);
    else if (!allowed.has(lcsc)) errors.push(`choices[${i}].lcsc "${lcsc}" 不在给定候选清单里（不允许编造）`);
    else {
      // 按功能块收窄：power_ldo 选了电压检测器这类"类别不对"的，在这里挡掉
      const perFn = allowedByFunction?.get(functionId);
      if (perFn && perFn.size > 0 && !perFn.has(lcsc)) {
        const fn = spec.functions.find((f) => f.id === functionId);
        errors.push(
          `choices[${i}].lcsc "${lcsc}" 不在功能块 ${functionId}[${fn?.blockKind ?? '?'}] 的候选中` +
            `（类别不对——请从该块列出的器件里选，或写进 gaps）`,
        );
      }
    }
    choices.push({
      functionId,
      lcsc,
      reason: String(rec.reason ?? ''),
      ...(rec.keyParams && typeof rec.keyParams === 'object'
        ? { keyParams: rec.keyParams as Record<string, string> }
        : {}),
    });
  }

  const gaps = Array.isArray(p.gaps) ? p.gaps.map(String) : [];
  if (errors.length > 0) return { plan: null, errors };
  return { plan: { choices, gaps }, errors };
}

export async function planParts(
  provider: LlmProvider,
  spec: ProductSpec,
  pool: PooledPart[],
  opts: ArchitectOptions = {},
): Promise<ArchitectResult> {
  const maxAttempts = opts.maxAttempts ?? 3;

  // 按功能块给候选，而不是把整个池子丢过去。
  // 之前"全池可选"导致「LDO」被选成「电压检测 IC」，功能不对、电路连不起来。
  const { digest, allowedByFunction } = candidatesByFunction(pool, spec.functions);

  // 允许的 C 码 = 各功能块候选的并集。
  // 校验时还会按**该功能块的**候选再收窄一次（见 validateChoices 的 perFunction）。
  const allowed = new Set<string>();
  for (const set of allowedByFunction.values()) {
    for (const lcsc of set) allowed.add(lcsc);
  }
  // 保底：如果所有功能块都没匹配到候选（基础库缺分类），退回全池，
  // 否则模型根本无件可选，会直接失败在格式校验上。
  if (allowed.size === 0) {
    for (const p of pool) allowed.add(p.lcsc.toUpperCase());
  }

  let feedback = '';
  let lastRaw = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const user = `产品：${spec.name}
概述：${spec.summary}

功能块：
${spec.functions.map((f) => `- ${f.id} [${f.blockKind}] ${f.name}：${f.description}`).join('\n')}

约束：
- 板尺寸上限 ${spec.structure.boardMax?.w ?? '?'}×${spec.structure.boardMax?.h ?? '?'}mm
- BOM 目标 ${spec.cost.targetCny} 元 × ${spec.cost.quantity} 片
- 工艺 ${spec.process.layers} 层 / 板厚 ${spec.process.thicknessMm}mm

每个功能块的候选器件（**只能从自己那一块里挑**，跨块挑会被校验拒绝）：
${digest}
${feedback ? `\n上一次输出有问题，请修正：\n${feedback}` : ''}`;

    let text: string;
    try {
      const res = await provider.complete(
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: user },
        ],
        [],
      );
      text = res.content;
    } catch (err) {
      return { ok: false, attempts: attempt, error: `模型调用失败：${(err as Error).message}`, raw: '' };
    }

    // 提取 JSON
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    lastRaw = fenced ? fenced[1]!.trim() : start >= 0 && end > start ? text.slice(start, end + 1) : text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(lastRaw);
    } catch (err) {
      feedback = `输出不是合法 JSON：${(err as Error).message}`;
      opts.onAttempt?.(attempt, 'JSON 解析失败');
      continue;
    }

    const { plan, errors } = validateChoices(parsed, spec, allowed, allowedByFunction);
    opts.onAttempt?.(attempt, errors.length === 0 ? 'ok' : `${errors.length} 个错误`);
    if (plan) return { ok: true, plan, attempts: attempt };

    feedback = errors.map((e) => `- ${e}`).join('\n');
  }

  return { ok: false, attempts: maxAttempts, error: `试了 ${maxAttempts} 次仍未通过校验`, raw: lastRaw };
}
