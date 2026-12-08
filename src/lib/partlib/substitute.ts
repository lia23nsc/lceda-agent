/**
 * 同规格替代件查找。
 *
 * **为什么需要**：A 路径只能用官方综合库器件，而用户/Agent 手上的 C 码常常
 * 只在本地库、或者干脆搜不到。这时 Agent 现在会停下来问人——
 * 但大多数情况它自己能找到等效件：「100nF 0402 换成另一个厂的 100nF 0402」。
 *
 * 器件池里没有结构化的容量/耐压字段（`PooledPart` 只有 model/name/package），
 * 所以规格要从**型号编码**解析：电阻/电容的 3~4 位码是行业通用约定。
 * 这也是 `architect.ts` 里 `describeValue` 用的同一套规则，
 * 但这里独立实现一份，避免 architect 的私有逻辑被外部依赖。
 */

import { loadPool, type PooledPart } from './part-pool.ts';

/** 封装尺寸本身也是 3~4 位数字，要排除掉 */
const PKG_RE = /^(0402|0603|0805|1206|1210|1812|2010|2512|0201|01005)$/;

/** 从型号里抠出规格码（电阻/电容的 3~4 位数字） */
export function specCode(p: { model?: string; name?: string }): string | null {
  const t = `${p.model ?? ''} ${p.name ?? ''}`.toUpperCase();
  const codes = [...new Set(t.match(/(?<!\d)\d{3,4}(?!\d)/g) ?? [])].filter((c) => !PKG_RE.test(c));
  return codes[0] ?? null;
}

/** 规格码 → 人可读值（电阻 Ω / 电容 F） */
export function describeSpec(code: string | null, category: string): string | null {
  if (!code) return null;
  const cat = (category ?? '').toLowerCase();
  if (cat === 'resistor') {
    const mant = code.length === 3 ? Number(code.slice(0, 2)) : Number(code.slice(0, 3));
    const pow = Number(code[code.length - 1]);
    if (!Number.isFinite(mant) || !Number.isFinite(pow)) return null;
    const ohm = mant * Math.pow(10, pow);
    if (ohm >= 1e6) return `${ohm / 1e6}MΩ`;
    if (ohm >= 1e3) return `${ohm / 1e3}kΩ`;
    return `${ohm}Ω`;
  }
  if (cat === 'capacitor' && code.length === 3) {
    const pf = Number(code.slice(0, 2)) * Math.pow(10, Number(code[2]));
    if (!Number.isFinite(pf)) return null;
    if (pf >= 1e6) return `${pf / 1e6}uF`;
    if (pf >= 1e3) return `${pf / 1e3}nF`;
    return `${pf}pF`;
  }
  return null;
}

export type Substitute = {
  lcsc: string;
  name: string;
  package: string;
  stock: number;
  /** 与原件相同的规格（如 100nF） */
  spec: string | null;
  /** 是否同为本地库可构建件 */
  inLocalLib: boolean;
};

export type SubstituteResult = {
  /** 原器件的规格画像 */
  target: {
    lcsc: string;
    category: string;
    package: string;
    spec: string | null;
    found: boolean;
  };
  /** 候选替代件（按库存降序，最多 8 个） */
  candidates: Substitute[];
  /** 匹配策略说明 */
  strategy: string;
  warnings: string[];
};

/**
 * 找同规格替代件。
 *
 * 匹配严格度从高到低：
 *   1. 同类别 + 同规格 + 同封装（最理想，直接换）
 *   2. 同类别 + 同规格（封装不同，需要确认能不能放得下）
 *   3. 同类别 + 同封装（规格不同，只能当参考）
 */
export function findSubstitutes(lcsc: string, limit = 8): SubstituteResult {
  const code = (lcsc ?? '').trim().toUpperCase();
  const pool = loadPool();
  const target = pool.find((p) => p.lcsc.toUpperCase() === code);

  const warnings: string[] = [];
  if (!target) {
    return {
      target: { lcsc: code, category: '', package: '', spec: null, found: false },
      candidates: [],
      strategy: '原器件不在器件池里，无法推断规格',
      warnings: [`${code} 不在器件池（可能是立创自编码器件或尚未构建），无法解析它的规格`],
    };
  }

  const cat = (target.category ?? '').toLowerCase();
  const pkg = (target.package ?? '').toLowerCase();
  const spec = specCode(target);
  const specText = describeSpec(spec, cat);

  // 只对「有规格概念」的类别做替代匹配；IC/MCU 这类换成别的型号风险太高
  const SPEC_CATEGORIES = new Set(['resistor', 'capacitor', 'inductor', 'crystal']);
  if (!SPEC_CATEGORIES.has(cat)) {
    return {
      target: { lcsc: code, category: cat, package: pkg, spec: specText, found: true },
      candidates: [],
      strategy: `${cat || '该类别'} 不适合按规格替换——换型号可能改变功能，应该按参数搜`,
      warnings: [`${cat || '该类别'} 没有可通用的规格码，建议用 eda_search 按参数搜`],
    };
  }

  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const tiers: Array<{ label: string; filter: (p: PooledPart) => boolean }> = [
    {
      label: '同规格 + 同封装',
      filter: (p) => p.category === cat && specCode(p) === spec && same(p.package ?? '', pkg),
    },
    {
      label: '同规格（封装不同，需确认放得下）',
      filter: (p) => p.category === cat && specCode(p) === spec,
    },
    {
      label: '同封装（规格不同，仅作参考）',
      filter: (p) => p.category === cat && same(p.package ?? '', pkg) && specCode(p) !== spec,
    },
  ];

  for (const tier of tiers) {
    const hits = pool
      .filter((p) => p.lcsc.toUpperCase() !== code && tier.filter(p))
      .sort((a, b) => b.stock - a.stock)
      .slice(0, limit);
    if (hits.length > 0) {
      if (tier !== tiers[0]) warnings.push(`没有完全同规格同封装的，退到「${tier.label}」`);
      return {
        target: { lcsc: code, category: cat, package: pkg, spec: specText, found: true },
        candidates: hits.map((p) => ({
          lcsc: p.lcsc,
          name: p.name,
          package: p.package,
          stock: p.stock,
          spec: describeSpec(specCode(p), cat),
          inLocalLib: false,
        })),
        strategy: tier.label,
        warnings,
      };
    }
  }

  return {
    target: { lcsc: code, category: cat, package: pkg, spec: specText, found: true },
    candidates: [],
    strategy: '池里没有可替换的同类件',
    warnings: [
      ...warnings,
      `器件池里没有 ${specText ?? '同规格'} 的 ${cat} —— 可以用 eda_search 搜网上库，或换设计方案`,
    ],
  };
}