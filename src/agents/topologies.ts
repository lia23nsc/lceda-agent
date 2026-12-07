/**
 * 确定性拓扑模板：常见电路的标准接法直接写死，不再让 LLM 每次重新发明。
 *
 * **为什么需要**：连线是本流程最不稳定的一环（要同时照顾位号、极性、NC 标记），
 * 实测同一条需求有时 1 次过、有时 3 次全挂。而 LDO 稳压、LED 限流、电阻分压
 * 这几类的接法**本来就是固定的**——没必要让模型自由发挥。
 *
 * 设计原则：
 *  · 模板只在**能完全确定**连接时才命中（拿不到引脚就放弃，交给 LLM）
 *  · 命中即给出全部网络，不做部分猜测（半对半错比不做更糟）
 *  · 靠**引脚名**识别角色（VIN/VOUT/GND/EN），不靠位号或 functionId
 *    ——位号是 D1/R1 这种通用编号，functionId 是模型起的名字，都不稳定
 */

import type { LocalPart } from '../lib/partlib/local-lib.ts';

export type TplPart = {
  refdes: string;
  lcsc: string;
  part: LocalPart;
  functionId: string;
  /**
   * 器件类别（resistor / capacitor / led / ldo …），从器件池查。
   *
   * **必须有**：光看引脚无法区分电阻和电容——两者都是「2 脚 + 脚名 1/2」。
   * 之前 isRes 把电容也认成电阻，导致「1 电容 + 1 电阻」误命中分压模板。
   */
  category?: string;
};

export type TplNet = { name: string; pins: string[]; note?: string };

export type TopologyHit = {
  /** 命中的模板 id */
  topology: string;
  nets: TplNet[];
  /** 给用户看的说明 */
  note: string;
};

type Pin = { number: string; name: string; type?: string };

/** 归一化引脚名，去掉空格和常见前缀符号 */
function norm(s: string): string {
  return String(s ?? '')
    .toUpperCase()
    .replace(/[\s_\-/]/g, '');
}

/** 判断引脚是否属于某类角色 */
function isKind(pin: Pin, kinds: RegExp): boolean {
  return kinds.test(norm(pin.name));
}

const GROUND_RE = /^(GND|AGND|DGND|PGND|VSS|GROUND|0V|COMMON)$/;
const VIN_RE = /^(VIN|IN|VIN1|VCC|VDD|VBUS|VI|INPUT|INP)$/;
const VOUT_RE = /^(VOUT|OUT|VO|OUTPUT|VOUT1)$/;
const EN_RE = /^(EN|CE|SHDN|ENABLE|ONOFF|STBY)$/;
const ADJ_RE = /^(ADJ|FB|VFB|SET)$/;

function pinsOf(p: TplPart): Pin[] {
  return (p.part.pins ?? []).map((x) => ({ number: String(x.number), name: String(x.name ?? ''), type: x.type }));
}

function findPin(p: TplPart, re: RegExp): Pin | undefined {
  return pinsOf(p).find((x) => isKind(x, re));
}

/** 引脚名是否"没有语义"（就是编号本身，比如 "4" / "5"） */
function unnamed(pin: Pin): boolean {
  return norm(pin.name) === norm(pin.number) || norm(pin.name) === '';
}

/**
 * 找出"输出脚"：优先语义名，其次按**未命名脚里编号最大的**推断。
 *
 * 为什么需要兜底：库里的引脚命名很不规范。实测 PT5108-33（SOT23-5）是
 * `1:VIN 2:VSS 3:CE 4:4 5:5` —— 输出脚（5 脚）名字就是 "5"，没有 VOUT。
 * 只认语义名的话模板永远识别不到稳压器输出，退化成走 LLM。
 * SOT23-5 / SOT89 这类封装的实际约定就是：IN 在前、OUT 在最后。
 */
function findOutPin(p: TplPart): Pin | undefined {
  const byName = findPin(p, VOUT_RE);
  if (byName) return byName;
  const pins = pinsOf(p);
  const candidates = pins.filter((x) => unnamed(x) && !isKind(x, GROUND_RE));
  if (candidates.length === 0) return undefined;
  return [...candidates].sort((a, b) => Number(b.number) - Number(a.number))[0];
}

/** 该器件是否是"有源主件"（有输入脚 + 输出脚 + 地脚） */
function looksLikeRegulator(p: TplPart): boolean {
  const pins = pinsOf(p);
  if (pins.length < 3) return false;
  const hasIn = pins.some((x) => isKind(x, VIN_RE));
  const hasGnd = pins.some((x) => isKind(x, GROUND_RE));
  // 输出脚允许靠"未命名脚里编号最大的"推断（库命名不规范，见 findOutPin）
  const hasOut = !!findOutPin(p);
  return hasIn && hasOut && hasGnd;
}

/** 两脚无源件的形状判定（电阻/电容都长这样，只能用来兜底） */
function twoPinPassive(p: TplPart): boolean {
  const n = pinsOf(p);
  return n.length === 2 && n.every((x) => /^(\d|[+-])$/.test(norm(x.name) || '1'));
}

function isCap(p: TplPart): boolean {
  const cat = (p.category ?? '').toLowerCase();
  if (cat) return cat === 'capacitor';
  return twoPinPassive(p);
}

function isRes(p: TplPart): boolean {
  const cat = (p.category ?? '').toLowerCase();
  if (cat) return cat === 'resistor';
  return twoPinPassive(p);
}

function isLed(p: TplPart): boolean {
  const n = pinsOf(p);
  if (n.length !== 2) return false;
  const names = n.map((x) => norm(x.name));
  return names.includes('A') || names.includes('K') || names.includes('ANODE') || names.includes('CATHODE');
}

/** 两脚器件的第 1 / 第 2 脚（按焊盘号排序，稳定） */
function twoPins(p: TplPart): [string, string] | null {
  const nums = pinsOf(p)
    .map((x) => x.number)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  if (nums.length !== 2) return null;
  return [nums[0]!, nums[1]!];
}

// ---------------------------------------------------------------------------
// 模板 1：LDO / 线性稳压
//   VIN  → 主件输入端 + 输入电容
//   VOUT → 主件输出端 + 输出电容
//   GND  → 主件地 + 所有电容另一端
//   EN   → 并入 VIN（接高使能）
// ---------------------------------------------------------------------------
function buildLdo(parts: TplPart[]): TopologyHit | null {
  const mains = parts.filter(looksLikeRegulator);
  if (mains.length !== 1) return null; // 多个/没有主件时不确定，交给 LLM
  const main = mains[0]!;
  const pinIn = findPin(main, VIN_RE);
  const pinOut = findOutPin(main);
  const pinGnd = findPin(main, GROUND_RE);
  if (!pinIn || !pinOut || !pinGnd) return null;

  const caps = parts.filter((p) => p !== main && isCap(p));
  const others = parts.filter((p) => p !== main && !isCap(p));
  // 只处理"主件 + 无源电容"的简单稳压电路；有别的有源件就交给 LLM
  if (others.length > 0) return null;

  // 电容怎么分输入/输出：按 functionId 关键词，分不出就按顺序（第一个输入、其余输出）
  const inKw = (p: TplPart): boolean => /in|输入|cin/i.test(p.functionId);
  const outKw = (p: TplPart): boolean => /out|输出|cout/i.test(p.functionId);
  let inCaps = caps.filter(inKw);
  let outCaps = caps.filter(outKw);
  const unassigned = caps.filter((c) => !inKw(c) && !outKw(c));
  if (unassigned.length > 0) {
    // 一个都没标 → 第一个当输入，其余输出；部分标了 → 剩下的都给输出（输出电容更常见）
    if (inCaps.length === 0 && outCaps.length === 0 && unassigned.length >= 1) {
      inCaps = [unassigned[0]!];
      outCaps = unassigned.slice(1);
    } else {
      outCaps = [...outCaps, ...unassigned];
    }
  }

  const vinPins: string[] = [`${main.refdes}.${pinIn.number}`];
  for (const c of inCaps) {
    const tp = twoPins(c);
    if (tp) vinPins.push(`${c.refdes}.${tp[0]}`);
  }
  const voutPins: string[] = [`${main.refdes}.${pinOut.number}`];
  for (const c of outCaps) {
    const tp = twoPins(c);
    if (tp) voutPins.push(`${c.refdes}.${tp[0]}`);
  }
  const gndPins: string[] = [`${main.refdes}.${pinGnd.number}`];
  for (const c of caps) {
    const tp = twoPins(c);
    if (tp) gndPins.push(`${c.refdes}.${tp[1]}`);
  }

  // EN/CE 接高 → 并进 VIN（单引脚使能网络是错的写法）
  const pinEn = findPin(main, EN_RE);
  if (pinEn) vinPins.push(`${main.refdes}.${pinEn.number}`);

  const nets: TplNet[] = [
    { name: 'VIN', pins: vinPins, note: '输入电源 + 输入电容' },
    { name: 'VOUT', pins: voutPins, note: '稳压输出 + 输出电容' },
    { name: 'GND', pins: gndPins, note: '公共地' },
  ];
  return {
    topology: 'ldo',
    nets,
    note: `LDO 模板：${main.refdes} 为主稳压器，${inCaps.length} 个输入电容、${outCaps.length} 个输出电容${pinEn ? '，EN 接 VIN' : ''}`,
  };
}

// ---------------------------------------------------------------------------
// 模板 2：LED 限流
//   VCC → 电阻一端
//   LED_MID → 电阻另一端 + LED 阳极
//   GND → LED 阴极
// ---------------------------------------------------------------------------
function buildLedLimit(parts: TplPart[]): TopologyHit | null {
  const leds = parts.filter(isLed);
  const ress = parts.filter((p) => isRes(p) && !isLed(p));
  if (leds.length !== 1 || ress.length !== 1) return null;
  const led = leds[0]!;
  const res = ress[0]!;
  if (parts.length !== 2) return null;

  const ledPins = pinsOf(led);
  const namedAnode = ledPins.find((x) => norm(x.name) === 'A' || norm(x.name) === 'ANODE');
  const cathode = ledPins.find((x) => norm(x.name) === 'K' || norm(x.name) === 'CATHODE');
  // 库里 LED 常只标阴极（实测 C2286 是 2:K 1:1，阳极就叫 "1"），
  // 所以有 K 没 A 时，另一脚按阳极处理。
  const anode = namedAnode ?? ledPins.find((x) => x !== cathode);
  if (!anode || !cathode) return null;
  const rp = twoPins(res);
  if (!rp) return null;

  return {
    topology: 'led-limit',
    nets: [
      { name: 'VCC', pins: [`${res.refdes}.${rp[0]}`], note: '限流电阻进电源' },
      { name: 'LED_A', pins: [`${res.refdes}.${rp[1]}`, `${led.refdes}.${anode.number}`], note: '经限流电阻驱动 LED 阳极' },
      { name: 'GND', pins: [`${led.refdes}.${cathode.number}`], note: 'LED 阴极接地' },
    ],
    note: `LED 限流模板：VCC → ${res.refdes} → ${led.refdes} 阳极 → 阴极 → GND`,
  };
}

// ---------------------------------------------------------------------------
// 模板 3：电阻分压
//   VIN → R1 一端
//   DIV_MID → R1 另一端 + R2 一端
//   GND → R2 另一端
// ---------------------------------------------------------------------------
function buildDivider(parts: TplPart[]): TopologyHit | null {
  if (parts.length !== 2) return null;
  const ress = parts.filter((p) => isRes(p) && !isLed(p));
  if (ress.length !== 2) return null;

  const [r1, r2] = ress as [TplPart, TplPart];
  const p1 = twoPins(r1);
  const p2 = twoPins(r2);
  if (!p1 || !p2) return null;

  return {
    topology: 'divider',
    nets: [
      { name: 'VIN', pins: [`${r1.refdes}.${p1[0]}`], note: '分压上臂接输入' },
      { name: 'DIV_MID', pins: [`${r1.refdes}.${p1[1]}`, `${r2.refdes}.${p2[0]}`], note: '分压中点（输出到 ADC）' },
      { name: 'GND', pins: [`${r2.refdes}.${p2[1]}`], note: '分压下臂接地' },
    ],
    note: `电阻分压模板：VIN → ${r1.refdes} → 中点 → ${r2.refdes} → GND`,
  };
}

/** 全部模板，按特异性从高到低尝试 */
export const TOPOLOGIES: Array<{ id: string; build: (parts: TplPart[]) => TopologyHit | null }> = [
  { id: 'led-limit', build: buildLedLimit },
  { id: 'divider', build: buildDivider },
  { id: 'ldo', build: buildLdo },
];

/**
 * 尝试用确定性模板生成连接方案。
 *
 * @returns 命中返回 nets；未命中返回 null（调用方应退回 LLM）
 */
export function tryTopology(parts: TplPart[]): TopologyHit | null {
  if (parts.length === 0) return null;
  for (const t of TOPOLOGIES) {
    const hit = t.build(parts);
    if (!hit) continue;
    // **把所有没用到的引脚显式标成 NC**：
    // 模板只连它认识的脚（VIN/VOUT/GND/EN），主件剩余的脚（NC/ADJ/散热焊盘）
    // 会悬空，ERC 就报「N$1 只有 1 个引脚」——看着像电路不通，实际是"这个脚不用"。
    // 显式标成 NC_<refdes>_<pin> 后，ERC 判 warning 并说明是未连接标记。
    const used = new Set(hit.nets.flatMap((n) => n.pins));
    const extras: TplNet[] = [];
    for (const p of parts) {
      for (const pin of pinsOf(p)) {
        const ref = `${p.refdes}.${pin.number}`;
        if (used.has(ref)) continue;
        extras.push({ name: `NC_${p.refdes}_${pin.number}`, pins: [ref], note: '未使用脚' });
      }
    }
    return { ...hit, nets: [...hit.nets, ...extras] };
  }
  return null;
}