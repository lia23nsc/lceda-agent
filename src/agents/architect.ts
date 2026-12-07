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

/** blockKind → 基础库里的候选分类关键词 */
const BLOCK_TO_CATEGORY: Record<string, string[]> = {
  power_ldo: ['Voltage Regulators - Linear'],
  power_dcdc: ['DC DC Converters', 'Voltage Regulators - DC DC'],
  mcu: [], // 基础库没有 MCU（实测），必然缺口
  usb: ['USB', 'Connectors'],
  led_indicator: ['LED'],
  button: ['Switches', 'Tactile'],
  sensor: ['Sensors'],
  radio: ['RF'],
  level_shift: ['Logic'],
  esd_protection: ['TVS', 'ESD'],
  power_battery: ['Battery'],
  other: [],
};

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
  const out: BasePart[] = [];
  for (const c of cats) out.push(...filterByCategory(lib, c));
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
3. reason 要具体（如"5V→3.3V，150mA 够用且库存 4 万"），不要写"合适"这种空话。
4. 只输出 JSON，不要 markdown 标记。`;

export type ArchitectOptions = {
  maxAttempts?: number;
  onAttempt?: (n: number, error: string) => void;
};

/** 校验模型给出的 C 码是否真的在候选池里 */
export function validateChoices(
  plan: unknown,
  spec: ProductSpec,
  allowed: Set<string>,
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
  const digest = buildPoolDigest(pool, 8);

  // 允许的 C 码集合 = 整个基础库。
  // 不按功能块收窄：基础库里没有 MCU 等分类，收窄会把合理选择也挡掉；
  // 选得合不合适是质量问题，不该由格式校验来管。
  const allowed = new Set(pool.map((p) => p.lcsc.toUpperCase()));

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

可选器件池（只能从这里挑 C 码）：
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

    const { plan, errors } = validateChoices(parsed, spec, allowed);
    opts.onAttempt?.(attempt, errors.length === 0 ? 'ok' : `${errors.length} 个错误`);
    if (plan) return { ok: true, plan, attempts: attempt };

    feedback = errors.map((e) => `- ${e}`).join('\n');
  }

  return { ok: false, attempts: maxAttempts, error: `试了 ${maxAttempts} 次仍未通过校验`, raw: lastRaw };
}
