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

/**
 * 从型号编码解析出**人类可读的阻值/容值**。
 *
 * **为什么必须做这一步**：候选列表原来只显示型号（如 `0603WAF3300T5E`），
 * 让模型自己解析编码——它把 `3300` 读成 3.3kΩ（实际是 330Ω），
 * 于是写下"候选无 300Ω"并报缺口，白白浪费一个完全正确的选项。
 * 直接把值写在候选里，模型就不会算错。
 *
 * 编码规则：
 *   电阻 4 位：3300 → 330×10⁰ = 330Ω    1001 → 100×10¹ = 1kΩ    1002 → 10kΩ
 *   电容 3 位：104 → 10×10⁴ pF = 100nF  105 → 1uF                106 → 10uF
 */
function describeValue(p: PooledPart): string | null {
  const t = `${p.model ?? ''} ${p.name ?? ''}`.toUpperCase();
  const PKG = /^(0402|0603|0805|1206|1210|1812|2010|2512|0201|01005)$/;
  const codes = [...new Set(t.match(/(?<!\d)\d{3,4}(?!\d)/g) ?? [])].filter((c) => !PKG.test(c));
  const code = codes[0];
  if (!code) return null;

  const cat = (p.category ?? '').toLowerCase();
  if (cat === 'resistor') {
    const mant = code.length === 3 ? Number(code.slice(0, 2)) : Number(code.slice(0, 3));
    const pow = Number(code[code.length - 1]);
    if (!Number.isFinite(mant) || !Number.isFinite(pow)) return null;
    const ohm = mant * Math.pow(10, pow);
    if (ohm >= 1e6) return `${(ohm / 1e6).toFixed(ohm % 1e6 === 0 ? 0 : 1)}MΩ`;
    if (ohm >= 1e3) return `${(ohm / 1e3).toFixed(ohm % 1e3 === 0 ? 0 : 1)}kΩ`;
    return `${ohm}Ω`;
  }
  if (cat === 'capacitor' && code.length === 3) {
    const pf = Number(code.slice(0, 2)) * Math.pow(10, Number(code[2]));
    if (!Number.isFinite(pf)) return null;
    if (pf >= 1e6) return `${(pf / 1e6).toFixed(pf % 1e6 === 0 ? 0 : 1)}uF`;
    if (pf >= 1e3) return `${(pf / 1e3).toFixed(pf % 1e3 === 0 ? 0 : 1)}nF`;
    return `${pf}pF`;
  }
  return null;
}

/**
 * 判断某个器件是否属于某功能块。
 *
 * **blockKind 是模型自己编的**（Spec 由 LLM 生成），实测经常直接填 `other`：
 *   `f-r-limit [blockKind=other] 限流电阻`   ← 电阻功能块被标成 other
 * 只按 blockKind 匹配必然 0 候选，然后模型只能报「缺口」。
 *
 * 所以匹配要看**三处文本**：blockKind + 功能块名字 + 描述。
 * 「限流电阻」「分压」「去耦电容」这些中文名字里带足了线索。
 */
function matchesBlock(p: PooledPart, blockKind: string, extra = ''): boolean {
  const cat = (p.category ?? '').toLowerCase();
  const hay = `${cat} ${(p.model ?? '').toLowerCase()} ${(p.name ?? '').toLowerCase()}`;
  const bk = blockKind.toLowerCase();

  const kws = BLOCK_KEYWORDS[blockKind] ?? [];
  if (kws.some((k) => hay.includes(k))) return true;

  const cats = BLOCK_TO_CATEGORY[blockKind] ?? [];
  if (cats.some((c) => cat.includes(c.toLowerCase()))) return true;

  // ---- 第一层：blockKind 能明确判断时，只认它 ----
  // 设备块本身含类别词（led / capacitor / crystal 等）时直接定论。
  // **不能让它落到词根兜底**：实测 `f-led` 的描述里可能带"带限流电阻"，
  // 如果兜底先命中"电阻"，LED 功能块的候选里就混进了电阻，
  // 模型会把 100Ω 当成"LED 内置限流电阻"选进 LED 块——校验也拦不住。
  const kindHint = bk;
  const kindCats: string[] = [];
  if (/led|indicator|发光|指示灯/.test(kindHint)) kindCats.push('led');
  if (/capacit|电容|decoup|去耦/.test(kindHint)) kindCats.push('capacitor');
  if (/resist|电阻/.test(kindHint)) kindCats.push('resistor');
  if (/crystal|osc|晶振/.test(kindHint)) kindCats.push('crystal');
  if (/diode|tvs|esd|二极管/.test(kindHint)) kindCats.push('diode', 'other');
  if (/mosfet|bjt|transistor|三极管|场效应/.test(kindHint)) kindCats.push('mosfet', 'bjt');
  if (/ldo|regulator|dcdc|稳压/.test(kindHint)) kindCats.push('ldo', 'dcdc');
  if (/mcu|单片机|微控制/.test(kindHint)) kindCats.push('mcu');
  // blockKind 确实带类别信息 → 只在这个范围内判定，不再看描述
  if (kindCats.length > 0) return kindCats.includes(cat);

  // ---- 第二层：blockKind 判不出来（常见是模型直接写 `other`），才用名字/描述兜底 ----
  const hint = `${bk} ${extra.toLowerCase()}`.toLowerCase();
  const fallbackCats: string[] = [];
  if (/resist|r_?div|divider|r_?limit|电阻|分压|限流|上拉|下拉/.test(hint)) fallbackCats.push('resistor');
  if (/capacit|^c_|_c$|cap_|decoup|filter|旁路|电容|滤波|去耦/.test(hint)) fallbackCats.push('capacitor');
  if (/led|indicator|指示|发光/.test(hint)) fallbackCats.push('led');
  if (/crystal|osc|晶振/.test(hint)) fallbackCats.push('crystal');
  if (/diode|tvs|esd|整流|防反/.test(hint)) fallbackCats.push('diode', 'other');
  if (/bjt|mosfet|transistor|三极管|场效应|开关管/.test(hint)) fallbackCats.push('bjt', 'mosfet');
  if (/button|switch|按键|拨动/.test(hint)) fallbackCats.push('other');
  return fallbackCats.length > 0 && fallbackCats.includes(cat);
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
    // **用户点名的器件直接锁定候选**：不参与选型、不许被替换。
    // 需求里写「LDO 用 C9900012741」时，选型把 LDO 换成别的型号 = 静默违背用户意图。
    const fixed = (f as { fixedLcsc?: string }).fixedLcsc?.trim().toUpperCase();
    if (fixed && /^C\d+$/i.test(fixed)) {
      allowedByFunction.set(f.id, new Set([fixed]));
      const pooled = pool.find((p) => p.lcsc.toUpperCase() === fixed);
      lines.push(`### ${f.id} [${f.blockKind}] ${f.name}`);
      lines.push(`用途：${f.description}`);
      lines.push(
        `候选（**用户指定，唯一，必须用它，不要写进 gaps**）：${fixed}` +
          (pooled
            ? `(${pooled.package}/${(pooled.model || pooled.name).slice(0, 24)}/库存${pooled.stock})`
            : '（该料不在本地器件池，系统会自动构建它的符号与封装——**这不是缺口**，照常选择即可）'),
      );
      lines.push('');
      continue;
    }
    // 把功能块的名字和描述一起交给匹配器：模型经常把 blockKind 填成 other，
    // 但 name（如「限流电阻」「分压」）里带足了类别线索
    const extra = `${f.name ?? ''} ${f.description ?? ''}`;
    const matched = pool.filter((p) => matchesBlock(p, f.blockKind, extra));

    // 候选选取：**先按"规格指纹"去重，再按库存排序**。
    //
    // 为什么不能直接 `sort by stock` 取前 N：电阻池有 185 个型号，
    // 库存最高的前 10 个全是 10kΩ / 4.7kΩ / 5.1kΩ 这类大阻值，
    // 模型要 300Ω 限流时在候选里根本看不到 330Ω，
    // 于是诚实地说"候选无 300Ω"并报缺口——实测踩过。
    //
    // 指纹 = 型号里的阻值/容值编码（如 0402WGF1001TCE → 1001 = 1kΩ）。
    // 每类只保留库存最高的一个，保证候选**覆盖不同规格**。
    const fingerprint = (p: PooledPart): string => {
      const t = `${p.model ?? ''} ${p.name ?? ''}`.toUpperCase();
      // 封装尺寸本身也是 4 位数字，要从候选码里排除掉
      const PKG = /^(0402|0603|0805|1206|1210|1812|2010|2512|0201|01005)$/;
      // 阻值/容值码是**中间**的 4 位数字：0603WAF1002T5E → 1002（=10kΩ）
      // 不能只盯末尾，末尾是 T5E 这种后缀
      const codes = [...new Set(t.match(/(?<!\d)\d{3,4}(?!\d)/g) ?? [])].filter((c) => !PKG.test(c));
      if (codes.length > 0) return `${p.category}:${codes.join('-')}`;
      return `${p.category}:${(p.model || p.name || p.lcsc).slice(0, 12)}`;
    };

    const byFp = new Map<string, PooledPart>();
    for (const p of [...matched].sort((a, b) => b.stock - a.stock)) {
      const fp = fingerprint(p);
      if (!byFp.has(fp)) byFp.set(fp, p);
    }

    // 取样：**一半按库存、一半按规格值均匀分布**。
    //
    // 纯按库存排序会挤掉常用但库存不算最高的型号：
    // 实测池里有 300Ω(C23025, 库存234万) 和 330Ω(C23138, 库存212万)，
    // 但 10kΩ 库存 5073 万，前 10 名全被大阻值占满 → 模型做 10mA 限流时
    // 看不到 330Ω，只能诚实报"候选无合适阻值"。
    //
    // 所以：库存 top 的一半保证"好买"，规格等间隔的另一半保证"值覆盖"。
    const uniq = [...byFp.entries()];
    const byStock = [...uniq].sort((a, b) => b[1].stock - a[1].stock);
    const half = Math.ceil(maxPerBlock / 2);
    const picked: PooledPart[] = [];
    const pickedFp = new Set<string>();
    const push = (entry: [string, PooledPart]): void => {
      if (picked.length >= maxPerBlock) return;
      if (pickedFp.has(entry[0])) return;
      picked.push(entry[1]);
      pickedFp.add(entry[0]);
    };

    // (a) **工程常用值优先**：电阻/电容的"黄金值"是实际设计最常用的，
    //     但它们库存往往不如 10kΩ/100nF 高，纯按库存排序会被挤掉。
    //     实测：做 10mA 限流要 330Ω，池里有（C23138, 库存212万），
    //     但 10kΩ 库存 5073 万，330Ω 排到库存第 20 名开外，永远进不了候选。
    //
    //     编码规则（必须用型号里的实际码，不能用欧姆值）：
    //       4 位码 = 前 3 位有效数字 + 第 4 位 10 的幂
    //       100Ω → 1000   330Ω → 3300   1kΩ → 1001   10kΩ → 1002   100kΩ → 1003
    //     3 位码 = 前 2 位有效数字 + 第 3 位幂（331 也是 330Ω），两种都收。
    const GOLDEN_R = ['1000', '101', '2200', '221', '3300', '331', '4700', '471',
                      '1001', '102', '2001', '202', '4701', '472', '1002', '103', '1003', '104'];
    const GOLDEN_C = ['104', '105', '103', '106', '102'];
    const golden = (p: PooledPart): boolean => {
      const fp = fingerprint(p);
      const code = fp.split(':')[1] ?? '';
      if (p.category === 'resistor') return GOLDEN_R.includes(code);
      if (p.category === 'capacitor') return GOLDEN_C.includes(code);
      return false;
    };

    // 先放黄金值：**按量程顺序逐个取**（100Ω → 330Ω → 1kΩ → 10kΩ…），
    // 不能按库存遍历，否则前 5 个全是 10k/4.7k/100k 这类高阻值，量程下端进不来。
    const goldenQuota = Math.max(4, Math.floor(maxPerBlock / 2));
    const order = (() => {
      // 从实际候选里推断这个功能块是电阻还是电容，选对应的量程序列
      const sample = byStock[0]?.[1];
      if (sample?.category === 'capacitor') return GOLDEN_C;
      if (sample?.category === 'resistor') return GOLDEN_R;
      return [...GOLDEN_R, ...GOLDEN_C];
    })();
    let goldenCount = 0;
    for (const code of order) {
      if (goldenCount >= goldenQuota) break;
      // 找这个码里库存最高的那个
      const hit = byStock.find(
        (e) => !pickedFp.has(e[0]) && (fingerprint(e[1]).split(':')[1] ?? '') === code,
      );
      if (!hit) continue;
      const before = picked.length;
      push(hit);
      if (picked.length > before) goldenCount++;
    }

    // (b) 再按库存补齐其余名额（保证"好买"）
    for (const e of byStock) push(e);

    // (c) 规格值等间隔取样补足
    const byValue = [...uniq].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
    if (byValue.length > 0) {
      const need = maxPerBlock - picked.length;
      if (need > 0) {
        const stride = Math.max(1, Math.floor(byValue.length / need));
        for (let i = 0; i < byValue.length && picked.length < maxPerBlock; i += stride) {
          push(byValue[i]!);
        }
        // 还有空位就按库存补齐
        for (const e of byStock) push(e);
      }
    }

    allowedByFunction.set(f.id, new Set(picked.map((p) => p.lcsc.toUpperCase())));

    lines.push(`### ${f.id} [${f.blockKind}] ${f.name}`);
    lines.push(`用途：${f.description}`);
    if (picked.length === 0) {
      lines.push('候选：（该类别在器件池里没有可用件 → 请写进 gaps，不要硬凑）');
    } else {
      const items = picked
        .map((p) => {
          const v = describeValue(p);
          const label = v ? `${p.package}/${v}` : `${p.package}/${(p.model || p.name).slice(0, 22)}`;
          return `${p.lcsc}(${label}/库存${p.stock})`;
        })
        .join(' ');
      lines.push(`候选（共 ${matched.length} 个型号，${byFp.size} 种规格，列 ${picked.length} 个，已覆盖不同规格值）：${items}`);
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
