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
  // **MCU 不是稳压器**：实测 CH32V003 有 VDD/VSS，加上"未命名脚里编号最大的"
  // 兜底把 8 脚当成输出脚，于是被判成稳压器、抢在 mcu-minimal 之前命中。
  // 稳压器不会有大量 GPIO 脚（PA0/PB1/PD6 这种）。
  // 注意必须用 pinTokens 按分量判断：norm() 会把 `PD6/A6/OSCI` 压成 `PD6A6OSCI`，
  // 之后再拿正则去匹配就永远匹配不上（这个顺序错误踩过一次）。
  const gpioLike = pins.filter((x) => pinTokens(x).some((t) => /^(P[A-Z]\d|[A-Z]{2}\d{1,2})$/.test(t)));
  if (gpioLike.length >= 4) return false;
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

/**
 * 把两脚无源件分成电容和电阻，**保证互斥**。
 *
 * 为什么需要：category 缺失时（用户手动给的 C 码可能不在池里，实测 C9900014224
 * 就是 category=undefined）isCap 和 isRes 的兜底都靠形状判断，会**同时返回 true**，
 * 于是一个电容被算两次，`caps.length + ress.length !== others.length` 恒成立，
 * 模板直接放弃、退回 LLM。互斥拆分后才能真正命中。
 *
 * 拆分顺序：先按 functionId 关键词（cap/电容 vs res/电阻），再按出现顺序交替兜底。
 */
function splitPassives(parts: TplPart[]): { caps: TplPart[]; ress: TplPart[] } {
  const caps: TplPart[] = [];
  const ress: TplPart[] = [];
  const undecided: TplPart[] = [];
  for (const p of parts) {
    if (!twoPinPassive(p)) continue;
    const cat = (p.category ?? '').toLowerCase();
    if (cat === 'capacitor') caps.push(p);
    else if (cat === 'resistor') ress.push(p);
    else if (/cap|电容|c\d|coupl|decoup|bypass|滤波/i.test(p.functionId)) caps.push(p);
    else if (/res|电阻|r\d|limit|pull|div/i.test(p.functionId)) ress.push(p);
    else undecided.push(p);
  }
  // 还分不出的：优先当电容（去耦/旁路更常见），但最多补到与已确定的同量级
  for (const p of undecided) {
    if (caps.length <= ress.length) caps.push(p);
    else ress.push(p);
  }
  return { caps, ress };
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

  const nonMain = parts.filter((p) => p !== main);
  const { caps, ress: ldoRess } = splitPassives(nonMain);
  // 只处理"主件 + 无源电容"的简单稳压电路；有电阻或其他有源件就交给 LLM
  if (caps.length + ldoRess.length !== nonMain.length) return null;
  if (ldoRess.length > 0) return null;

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
  const nonLed = parts.filter((p) => !isLed(p));
  if (leds.length !== 1 || nonLed.length !== 1) return null;
  const { caps: ledCaps, ress } = splitPassives(nonLed);
  if (ledCaps.length !== 0 || ress.length !== 1) return null;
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
  const { caps, ress } = splitPassives(parts);
  if (caps.length !== 0 || ress.length !== 2) return null;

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

/**
 * 引脚名的**分量**：MCU 的引脚名常是复合功能，如 `PD6/A6/OSCI`、`VDD/VDDA`。
 * 直接归一化会把斜杠吃掉（`PD6A6OSCI`），导致 VDD 之类的段匹配不上。
 * 所以按 `/` `,` 拆开逐段判断。
 */
function pinTokens(pin: Pin): string[] {
  return String(pin.name ?? '')
    .split(/[/,]/)
    .map((x) => norm(x))
    .filter(Boolean);
}

/** 引脚是否有某个角色（按分量匹配） */
function hasRole(pin: Pin, re: RegExp): boolean {
  const toks = pinTokens(pin);
  if (toks.length === 0) return re.test(norm(pin.name));
  return toks.some((t) => re.test(t));
}

const MCU_VDD_RE = /^(VDD|VDDA|VDDIO|VCC|AVDD|DVDD|VDD3V3|VDD5V)$/;
const MCU_VSS_RE = /^(VSS|VSSA|GND|AGND|DGND)$/;
const MCU_RST_RE = /^(NRST|NRESET|RESET|RST|RSTN|MCLR)$/;

// ---------------------------------------------------------------------------
// 模板 5：USB Type-C 取电（sink）
//
// **CC 电阻是硬性要求**：Type-C 主机只有在 CC1/CC2 上各看到一个 5.1kΩ 下拉，
// 才会认为对面是个设备并开启 VBUS 输出。不接 CC 电阻 = 插上完全没电，
// 而且这种错非常隐蔽（板子看起来正常、就是不上电）。
//
// 接法：
//   VBUS → 所有 VBUS 脚（A4B9/B4A9 这类）
//   GND  → 所有 GND 脚 + SHELL
//   CC1  → 电阻1 → GND
//   CC2  → 电阻2 → GND
//   数据脚（DP/DN/SBU）先标 NC —— 只取电不通信时不需要
// ---------------------------------------------------------------------------
const CC_RE = /^(CC1|CC2|CC)$/;
const VBUS_RE = /^(VBUS|VBU?S|V\+|5V|VBUS1)$/;
const USB_GND_RE = /^(GND|VSS|SHELL|SHIELD|EP)$/;

/** 是不是 USB Type-C 连接器：有 CC1/CC2 脚 */
function looksLikeTypeC(p: TplPart): boolean {
  const pins = pinsOf(p);
  return pins.some((x) => hasRole(x, /^CC[12]$/));
}

function buildUsbCPower(parts: TplPart[]): TopologyHit | null {
  const connectors = parts.filter(looksLikeTypeC);
  if (connectors.length !== 1) return null;
  const conn = connectors[0]!;
  const pins = pinsOf(conn);

  const ccPins = pins.filter((x) => hasRole(x, CC_RE));
  if (ccPins.length < 2) return null; // 单片 CC 的简易座子不确定，交给 LLM

  const vbusPins = pins.filter((x) => hasRole(x, VBUS_RE));
  const gndPins = pins.filter((x) => hasRole(x, USB_GND_RE));
  if (vbusPins.length === 0 || gndPins.length === 0) return null;

  const others = parts.filter((p) => p !== conn);
  const { caps, ress } = splitPassives(others);
  // 只处理「Type-C + 两个 CC 下拉电阻（可带去耦电容）」；有别的有源件就交给 LLM
  if (caps.length + ress.length !== others.length) return null;
  if (ress.length !== 2) return null;

  const vbus = vbusPins.map((x) => `${conn.refdes}.${x.number}`);
  const gnd = gndPins.map((x) => `${conn.refdes}.${x.number}`);

  // 去耦电容：一端 VBUS、一端 GND（VBUS 上放电容是常规做法）
  for (const c of caps) {
    const tp = twoPins(c);
    if (!tp) return null;
    vbus.push(`${c.refdes}.${tp[0]}`);
    gnd.push(`${c.refdes}.${tp[1]}`);
  }

  // 两个 CC 脚各串一个电阻到 GND
  const [r1, r2] = ress as [TplPart, TplPart];
  const p1 = twoPins(r1);
  const p2 = twoPins(r2);
  if (!p1 || !p2) return null;

  const nets: TplNet[] = [
    { name: 'VBUS_5V', pins: vbus, note: 'Type-C 取电输出' },
    { name: 'GND', pins: [...gnd, `${r1.refdes}.${p1[1]}`, `${r2.refdes}.${p2[1]}`], note: '公共地 + CC 下拉接地端' },
    { name: `CC1_${conn.refdes}`, pins: [`${conn.refdes}.${ccPins[0]!.number}`, `${r1.refdes}.${p1[0]}`], note: 'CC1 经电阻下拉' },
    { name: `CC2_${conn.refdes}`, pins: [`${conn.refdes}.${ccPins[1]!.number}`, `${r2.refdes}.${p2[0]}`], note: 'CC2 经电阻下拉' },
  ];

  return {
    topology: 'usb-c-power',
    nets,
    note:
      `Type-C 取电模板：${conn.refdes} 的 VBUS 引出、GND 接地，` +
      `CC1/CC2 各经 ${r1.refdes}/${r2.refdes} 下拉到 GND` +
      `（**这两个电阻必须是 5.1kΩ**，否则主机不供电）` +
      (caps.length ? `，另有 ${caps.length} 个 VBUS 去耦电容` : ''),
  };
}

/** 是不是 MCU：有 VDD 和 VSS，且引脚足够多（排除普通 IC） */
function looksLikeMcu(p: TplPart): boolean {
  const cat = (p.category ?? '').toLowerCase();
  const pins = pinsOf(p);
  if (cat === 'mcu') return pins.length >= 6;
  if (pins.length < 6) return false;
  const hasVdd = pins.some((x) => hasRole(x, MCU_VDD_RE));
  const hasVss = pins.some((x) => hasRole(x, MCU_VSS_RE));
  return hasVdd && hasVss;
}

// ---------------------------------------------------------------------------
// 模板 4：MCU 最小系统（电源 + 去耦 + 复位上拉）
//   VCC → 所有 VDD 脚 + 去耦电容一端 + 复位上拉电阻一端
//   GND → 所有 VSS 脚 + 去耦电容另一端
//   NRST → 复位脚 + 上拉电阻另一端
//   其余脚 → NC
//
// 只做「能保证正确」的部分：晶振负载电容、BOOT 配置、调试口引出都需要
// 型号特定知识，不做猜测——那些留给用户或后续模板。
// ---------------------------------------------------------------------------
function buildMcuMinimal(parts: TplPart[]): TopologyHit | null {
  const mcus = parts.filter(looksLikeMcu);
  if (mcus.length !== 1) return null;
  const mcu = mcus[0]!;
  const pins = pinsOf(mcu);

  const vddPins = pins.filter((x) => hasRole(x, MCU_VDD_RE));
  const vssPins = pins.filter((x) => hasRole(x, MCU_VSS_RE));
  if (vddPins.length === 0 || vssPins.length === 0) return null;

  // 除了 MCU，只接受电容和电阻（去耦 + 上拉）；有别的有源件就交给 LLM
  const others = parts.filter((p) => p !== mcu);
  const { caps, ress } = splitPassives(others);
  if (caps.length + ress.length !== others.length) return null; // 有非无源件 → 交给 LLM

  const vccPins: string[] = vddPins.map((x) => `${mcu.refdes}.${x.number}`);
  const gndPins: string[] = vssPins.map((x) => `${mcu.refdes}.${x.number}`);

  // 去耦电容：一端 VCC、一端 GND
  for (const c of caps) {
    const tp = twoPins(c);
    if (!tp) return null;
    vccPins.push(`${c.refdes}.${tp[0]}`);
    gndPins.push(`${c.refdes}.${tp[1]}`);
  }

  // 复位上拉：只有一个电阻且有 NRST 脚时才用
  const rstPin = pins.find((x) => hasRole(x, MCU_RST_RE));
  const nets: TplNet[] = [];
  if (rstPin && ress.length === 1) {
    const rp = twoPins(ress[0]!);
    if (!rp) return null;
    vccPins.push(`${ress[0]!.refdes}.${rp[0]}`);
    nets.push({
      name: 'NRST',
      pins: [`${mcu.refdes}.${rstPin.number}`, `${ress[0]!.refdes}.${rp[1]}`],
      note: '复位脚 + 上拉到 VCC',
    });
  } else if (ress.length > 0) {
    // 有电阻但没法确定接到哪 → 不确定，整体放弃
    return null;
  }

  const note =
    `MCU 最小系统模板：${mcu.refdes} 的 ${vddPins.length} 个电源脚接 VCC、` +
    `${vssPins.length} 个地脚接 GND，${caps.length} 个去耦电容` +
    (rstPin && ress.length === 1 ? '，复位脚经电阻上拉到 VCC' : '') +
    '；其余脚标 NC（晶振/BOOT/调试口需要型号特定知识，不做猜测）';

  return {
    topology: 'mcu-minimal',
    nets: [
      { name: 'VCC', pins: vccPins, note: 'MCU 电源 + 去耦电容' },
      { name: 'GND', pins: gndPins, note: 'MCU 地 + 去耦电容' },
      ...nets,
    ],
    note,
  };
}


// ---------------------------------------------------------------------------
// 模板 6：按键去抖（上拉 + 按键 + 去抖电容）
//
//   VCC  → 上拉电阻一端
//   BTN  → 上拉电阻另一端 + 按键一端 + 去抖电容一端（这是信号节点）
//   GND  → 按键另一端 + 去抖电容另一端
//
// 为什么值得写死：这是最基础的输入电路，接法完全固定。
// 但 LLM 常犯两个错：① 把上拉接到信号侧和按键并联（等于没上拉）
// ② 忘了按键另一端要接地，画成"按键串在信号线中间"。
// ---------------------------------------------------------------------------

/** 按键：category 优先，其次看位号/功能名/引脚名 */
function looksLikeSwitch(p: TplPart): boolean {
  const cat = (p.category ?? '').toLowerCase();

  // **不能用「category 存在就直接返回它的判定结果」。**
  // 实测踩过：立创的轻触开关（C318884 / TS-1187A-B-A-B）category 是 `other`，
  // 而原来写的是 `if (cat) return /switch|.../.test(cat)` ——
  // `other` 不匹配就 return false，永远不看位号/功能名，模板彻底不命中。
  // 正确做法：明确属于别的已知类别才排除；other/unknown 继续看其它线索。
  const OTHER_KINDS =
    /^(resistor|capacitor|inductor|ferrite|led|diode|bjt|mosfet|ldo|dcdc|mcu|crystal|connector)$/;
  if (cat && OTHER_KINDS.test(cat)) return false;
  if (/switch|button|key|tact/i.test(cat)) return true;

  // 位号：S1/S2/SW1/KEY1/BTN1
  if (/^(sw|key|btn|s\d)/i.test(p.refdes)) return true;
  // 功能名（模型起的名字，常带中文）
  if (/(sw|key|btn|button|switch|按键|开关|轻触|tact)/i.test(p.functionId)) return true;

  const n = pinsOf(p);
  if (n.length !== 2 && n.length !== 4) return false;
  const names = n.map((x) => norm(x.name)).join(' ');
  return /switch|button|key/i.test(names);
}

/**
 * 按键的**两个电气端子**（返回两组，每组是对外短接的脚）。
 *
 * 2 脚按键：两组各一个脚。
 *
 * **4 脚轻触开关**（TS-1187、TS-1185 这类，最主流的封装）：
 * 内部是两两短接的 —— A 与 2 同侧、C 与 4 同侧，按下时两侧导通。
 * 所以对外只有「信号侧」和「地侧」两个端子，每一侧有 2 个脚。
 *
 * 踩过的坑：原来只用 `twoPins()`（要求恰好 2 脚），实测用户给的
 * TS-1187A-B-A-B 是 4 脚的 A/C/2/4，模板直接返回 null 退回 LLM；
 * 而 LLM 对着 4 个脚也说不清该接哪两个，连着报「模型不确定」。
 *
 * 同一侧的判定：封装丝印通常是
 *     A   C
 *     2   4
 * 即排序后**交替**属于两侧（0-2 一组、1-3 一组）。
 * 名字里有 A/C 时优先按名字（A 侧 / C 侧）。
 */
function switchTerminals(p: TplPart): { signal: string[]; ground: string[] } | null {
  const pins = pinsOf(p);
  const nums = pins
    .map((x) => x.number)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));

  if (nums.length === 2) return { signal: [nums[0]!], ground: [nums[1]!] };
  if (nums.length !== 4) return null;

  // 优先按 A/C 命名分组（A 与第二个脚同侧、C 与第四个同侧）
  const byName = (re: RegExp): string | undefined => pins.find((x) => re.test(norm(x.name)))?.number;
  const hasAC = byName(/^A$/) !== undefined && byName(/^C$/) !== undefined;
  if (hasAC) {
    // A 组：[A, 第 3 个]；C 组：[C, 第 4 个]
    return { signal: [nums[0]!, nums[2]!], ground: [nums[1]!, nums[3]!] };
  }
  // 无命名线索：交替分组（0,2 一侧 / 1,3 一侧）
  return { signal: [nums[0]!, nums[2]!], ground: [nums[1]!, nums[3]!] };
}

function buildButtonDebounce(parts: TplPart[]): TopologyHit | null {
  const switches = parts.filter(looksLikeSwitch);
  if (switches.length !== 1) return null; // 多个/没有按键时不确定
  const sw = switches[0]!;

  const others = parts.filter((p) => p !== sw);
  const { caps, ress } = splitPassives(others);
  // 只处理「1 个电阻 + 0~1 个电容」的标准去抖；其余组合交给 LLM
  if (ress.length !== 1) return null;
  if (caps.length > 1) return null;
  if (ress.length + caps.length !== others.length) return null;

  const pull = ress[0]!;
  const debounceCap = caps[0];
  const pullPins = twoPins(pull);
  // 按键用 switchTerminals：4 脚轻触开关（TS-1187 这类）也能取到两个电气端子
  const swPins = switchTerminals(sw);
  if (!pullPins || !swPins) return null;

  // 上拉电阻：一脚接 VCC，另一脚接信号节点
  const vccPins = [`${pull.refdes}.${pullPins[0]}`];
  // 4 脚按键的同一侧是内部短接的，把两个脚都接上（避免被后续 NC 逻辑误标成悬空）
  const btnPins = [
    `${pull.refdes}.${pullPins[1]}`,
    ...swPins.signal.map((n) => `${sw.refdes}.${n}`),
  ];
  const gndPins = swPins.ground.map((n) => `${sw.refdes}.${n}`);

  // 去抖电容并联在按键两端：一脚信号、一脚地
  if (debounceCap) {
    const cp = twoPins(debounceCap);
    if (!cp) return null;
    btnPins.push(`${debounceCap.refdes}.${cp[0]}`);
    gndPins.push(`${debounceCap.refdes}.${cp[1]}`);
  }

  return {
    topology: 'button-debounce',
    nets: [
      { name: 'VCC', pins: vccPins },
      { name: 'BTN', pins: btnPins, note: '按键信号，接 MCU 的 GPIO 输入' },
      { name: 'GND', pins: gndPins },
    ],
    note:
      `按键去抖：${pull.refdes} 上拉到 VCC，${sw.refdes} 另一端接地，` +
      (debounceCap ? `${debounceCap.refdes} 并联去抖，` : '') +
      '按下时 BTN 被拉到 GND，松开时被上拉回 VCC（低有效）',
  };
}

/** 全部模板，按特异性从高到低尝试 */
export const TOPOLOGIES: Array<{ id: string; build: (parts: TplPart[]) => TopologyHit | null }> = [
  // Type-C 放最前：它有 16 个脚、含 VBUS/GND，容易被 ldo 模板误判成稳压器
  { id: 'usb-c-power', build: buildUsbCPower },
  { id: 'led-limit', build: buildLedLimit },
  { id: 'button-debounce', build: buildButtonDebounce },
  { id: 'divider', build: buildDivider },
  { id: 'mcu-minimal', build: buildMcuMinimal },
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