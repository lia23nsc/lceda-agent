/**
 * 配套无源件补齐：模型只按"功能块"选器件，会漏掉电阻电容这类"电路常识件"。
 *
 * 缺了它们的后果很具体：LED 没有限流电阻 → 会烧；IC 没有去耦电容 → 电源不稳；
 * 触摸焊盘没有 RC → 无法工作。所以这一步不交给模型，用规则补齐——**确定性比灵活更重要**。
 *
 * 规则来源是通用工程实践，不是某个厂商的特例。
 */

import type { PooledPart } from '../lib/partlib/part-pool.ts';
import type { LocalPart } from '../lib/partlib/local-lib.ts';

export type Supplement = {
  lcsc: string;
  role: string;
  /** 为哪个器件服务 */
  forRefdes?: string;
};

export type SupplementRule = {
  id: string;
  /** 满足什么条件才需要补 */
  trigger: (ctx: { part: LocalPart; lcsc: string }) => boolean;
  /** 从池子里找哪个规格 */
  match: (p: PooledPart) => boolean;
  /** 补几个 */
  count: number;
  role: string;
  /**
   * 跳过「已有同类件就不补」的检查。
   * 用于分压配对这类规则：**已选的那个器���正是触发条件**，
   * 不能把它当成「已经满足需求」。不加这个标志，规则永远不触发。
   */
  skipAlready?: boolean;
};

/** 引脚名里是否含电源 */
function hasPowerPin(part: LocalPart): boolean {
  // 电源引脚命名远不止 VCC/VDD：
  //  · LDO 常用 VIN / VOUT（AMS1117、XC6206 都是）
  //  · 电池供电类用 VBAT / VSYS
  //  · USB 取电用 VBUS
  // 之前只认 VDD/VCC 系列，导致 AMS1117 被判定成"没有电源引脚"。
  return part.pins.some((p) =>
    /^(VDD|VCC|AVDD|DVDD|VDDIO|VIN|VOUT|VBAT|VBUS|VSYS|VREG|VDDA)/i.test(p.name || ''),
  );
}

/** 是否是 LED（靠型号/描述判断） */
/**
 * 是否是 LED。
 *
 * **不能只靠 title 里的字面 "LED"**：实测池里的红光是 `KT-0603R`
 * （title = "Hubei KENTO Elec KT-0603R"），根本不含 "LED"，
 * 于是限流电阻那条规则一次都没触发过——LED 电路永远是"两颗引脚全悬空"。
 *
 * 所以优先用**池里的 category**（可靠），title/package 只作兜底。
 */
function looksLikeLed(part: LocalPart, category?: string): boolean {
  if (category) return category.toLowerCase() === 'led';
  const t = `${part.title} ${part.package}`.toUpperCase();
  return /LED|WS2812|SK6812/.test(t);
}

/** 是否是需要去耦的有源器件（引脚数 ≥ 5 且有电源脚） */
function isActiveIc(part: LocalPart): boolean {
  // ≥3 脚 + 有电源引脚即视作有源器件。
  // 原来写 ≥5，把 SOT-223 的 AMS1117（3 脚）、SOT-23-3 的 XC6206（3 脚）
  // 这类小封装 LDO 全部排除，于是"补去耦电容"一条规则都触发不了，
  // 生成出来的电路只有裸 IC、VIN/VOUT 悬空。
  // 三极管/二极管不会被误判：它们的引脚名是 B/C/E、A/K，不含电源名。
  return part.pins.length >= 3 && hasPowerPin(part);
}

const VALUE_PATTERNS = {
  cap100n: /100nF|0\.1uF|104/i,
  cap1u: /1uF|105/i,
  cap10u: /10uF|106/i,
  r1k: /1kΩ|1KΩ|1001/i,
  r10k: /10kΩ|10KΩ|1002/i,
  r330: /330Ω|330R|331/i,
};

export const SUPPLEMENT_RULES: SupplementRule[] = [
  {
    id: 'decoupling',
    trigger: ({ part }) => isActiveIc(part),
    match: (p) => p.category === 'capacitor' && VALUE_PATTERNS.cap100n.test(p.name),
    count: 1,
    role: '去耦电容 100nF（电源稳定）',
  },
  {
    id: 'bulk',
    trigger: ({ part }) => isActiveIc(part),
    match: (p) => p.category === 'capacitor' && VALUE_PATTERNS.cap10u.test(p.name),
    count: 1,
    role: '储能电容 10uF（抑制跌落）',
  },
  {
    id: 'led-limit',
    // **已有电阻就不要再补**：实测 architect 已经把限流电阻选进来了，
    // supplement 又追加一个，结果板上有两个电阻（6 焊盘）、ERC 报错。
    trigger: ({ part, category, existing }) =>
      looksLikeLed(part, category) && !(existing?.has('resistor') ?? false),
    match: (p) => p.category === 'resistor' && (VALUE_PATTERNS.r1k.test(p.name) || VALUE_PATTERNS.r330.test(p.name)),
    count: 1,
    role: 'LED 限流电阻（防止过流）',
  },
  {
    id: 'divider-pair',
    // **分压必须成对**：Spec 层模型通常只生成一个「分压电阻」功能块、
    // 选一个电阻，但分压器需要上臂 + 下臂两个。实测 5V→1.8V 分压
    // 只出了 1 个电阻（2 焊盘），输出端悬空、ERC 报单引脚网络。
    // **必须确认是分压场景**：只看「电阻数量===1」会误伤 LED 限流电阻
    // （LED 场景也只有一个电阻），结果多补一个电阻、6 焊盘、ERC 报错。
    trigger: ({ category, existingCount, specText }) =>
      category === 'resistor' &&
      (existingCount?.get('resistor') ?? 0) === 1 &&
      /分压|divider|采样|分压器/i.test(specText ?? ''),
    match: (p) => p.category === 'resistor',
    count: 1,
    role: '分压/分压器第二只电阻（分压需要上臂+下臂）',
    skipAlready: true,
  },
  {
    id: 'pullup',
    trigger: ({ part }) =>
      part.pins.some((p) => /^(SDA|SCL|NRST|RESET|BOOT0?)/i.test(p.name || '')),
    match: (p) => p.category === 'resistor' && VALUE_PATTERNS.r10k.test(p.name),
    count: 1,
    role: '上拉电阻 10k（I2C/复位/BOOT）',
  },
];

export type SupplementResult = {
  supplements: Supplement[];
  /** 规则命中但池子里找不到合适规格 */
  unmet: string[];
};

/**
 * 为一组已选器件推导需要补的无源件。
 * 同一个料号只补一次，避免五颗 IC 各配一颗去耦电容时重复买。
 */
export function supplementPassives(
  placed: Array<{ refdes: string; lcsc: string; part: LocalPart }>,
  pool: PooledPart[],
  opts: { specText?: string } = {},
): SupplementResult {
  const supplements: Supplement[] = [];
  const unmet: string[] = [];
  const usedLcsc = new Set(placed.map((p) => p.lcsc.toUpperCase()));
  const picked = new Set<string>();

  // 已放置器件的**类别集合**：用来避免重复补件。
  // 实测：architect 已经把限流电阻选进来了，supplement 又追加一个，
  // 结果板上两个电阻（6 焊盘）、ERC 报错。
  const existing = new Set<string>();
  const existingCount = new Map<string, number>();
  for (const it of placed) {
    const p0 = pool.find((x) => x.lcsc.toUpperCase() === it.lcsc.toUpperCase());
    if (p0?.category) {
      const cat = p0.category.toLowerCase();
      existing.add(cat);
      existingCount.set(cat, (existingCount.get(cat) ?? 0) + 1);
    }
  }

  for (const item of placed) {
    // 从池里查这个器件的 category（LocalPart 自己不带 category）
    const pooled = pool.find((x) => x.lcsc.toUpperCase() === item.lcsc.toUpperCase());
    for (const rule of SUPPLEMENT_RULES) {
      if (!rule.trigger({ part: item.part, lcsc: item.lcsc, category: pooled?.category, existing, existingCount, specText: opts.specText })) continue;

      // 已经有一个满足该规则的件就不再补（比如用户自己选了电容）
      // skipAlready 的规则除外：它们的语义是「要成对/要多个」
      if (!rule.skipAlready) {
        const already = pool.find((p) => rule.match(p) && usedLcsc.has(p.lcsc.toUpperCase()));
        if (already) continue;
      }

      const candidate = pool
        .filter((p) => rule.match(p) && !usedLcsc.has(p.lcsc.toUpperCase()))
        .sort((a, b) => b.stock - a.stock)[0];

      if (!candidate) {
        unmet.push(`${item.lcsc} 需要 ${rule.role}，但池子里没有匹配规格`);
        continue;
      }

      const key = `${candidate.lcsc}::${rule.id}`;
      if (picked.has(key)) continue;
      picked.add(key);

      supplements.push({
        lcsc: candidate.lcsc,
        role: `${rule.role}（为 ${item.refdes || item.lcsc}）`,
        forRefdes: item.refdes,
      });
    }
  }

  return { supplements, unmet };
}
