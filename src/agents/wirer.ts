/**
 * wirer：把「一块板要完成什么」翻译成「哪些引脚连在一起」。
 *
 * 这是 agent 的第三处智能，也是最容易出错的一处——所以有三道闸：
 *  1. 模型只能引用**真实存在的引脚**（引脚清单从本地库解析得到）；
 *  2. 检查电气冲突（两个输出直连、电源与地同网、输入无驱动）；
 *  3. 生成后由 ERC 再验一遍，形成闭环。
 *
 * 模型做拓扑，工程做事实判定。
 */

import type { LlmProvider } from '../agent/types.ts';
import type { ProductSpec } from '../ir/spec.ts';
import type { LocalPart, LocalPin } from '../lib/partlib/local-lib.ts';

export type PlacedPart = {
  refdes: string;
  lcsc: string;
  part: LocalPart;
  /** SPEC 里对应的功能块 */
  functionId: string;
};

export type NetSpec = {
  name: string;
  /** `REFDES.PIN` 形式 */
  pins: string[];
  /** 网络用途说明 */
  note?: string;
};

export type WiringPlan = {
  nets: NetSpec[];
  /** 模型主动声明的不确定项 */
  concerns: string[];
};

export type WiringResult =
  | { ok: true; plan: WiringPlan; attempts: number }
  | { ok: false; attempts: number; error: string; raw: string; issues: string[] };

/** 引脚类型归一 */
function pinKind(t: string): string {
  return String(t || 'UNDEFINED').toUpperCase();
}

/**
 * 从引脚名推断电气类型。
 *
 * 为什么需要：官方库的 shape 里电气类型编码大多是 0（UNDEFINED），
 * 真实器件拉下来十几个脚全是 UNDEFINED。不推断的话模型没有判断依据，
 * ERC 也没法判"输入无驱动"。
 *
 * 推断是**保守**的：只认明确的电源/地命名，其余保持原样。
 */
export function inferPinType(name: string, rawType: string): string {
  const raw = pinKind(rawType);
  if (raw !== 'UNDEFINED') return raw;
  const n = (name || '').toUpperCase();
  if (/^(VSS|GND|AGND|DGND|PGND|VSSA|VSSD|EP|GNDPAD)$/.test(n) || /GND|VSS/.test(n)) return 'GROUND';
  if (/^(VDD|VCC|VBUS|VBAT|VIN|AVDD|DVDD|VDDIO|VDDA|VREF)/.test(n) || /^(VDD|VCC|VBUS|VBAT)/.test(n)) return 'POWER';
  if (/^(NRST|RESET|RST|BOOT0?|EN|CE|SHDN)$/.test(n)) return 'INPUT';
  if (/^(SDA|SCL|SDO|SDI|MOSI|MISO|SCK|CLK|D\+|D-|TX|RX|SWDIO|SWCLK|DP|DM)$/.test(n)) return 'BIDIRECTIONAL';
  return 'PASSIVE';
}

/** 静态检查：结构合法性 + 电气冲突 */
export function validateWiring(
  raw: unknown,
  placed: PlacedPart[],
): { plan: WiringPlan | null; issues: string[] } {
  const issues: string[] = [];
  const notes: string[] = [];

  if (!raw || typeof raw !== 'object') return { plan: null, issues: ['输出不是对象'] };
  const obj = raw as { nets?: unknown; concerns?: unknown };
  if (!Array.isArray(obj.nets)) return { plan: null, issues: ['缺少 nets 数组'] };

  // 建引脚索引
  const pinIndex = new Map<string, { part: PlacedPart; pin: LocalPin }>();
  for (const p of placed) {
    for (const pin of p.part.pins) {
      pinIndex.set(`${p.refdes}.${pin.number}`, { part: p, pin });
    }
  }

  const nets: NetSpec[] = [];
  const usedPins = new Set<string>();
  const netNames = new Set<string>();

  for (const [i, n] of obj.nets.entries()) {
    if (!n || typeof n !== 'object') {
      issues.push(`nets[${i}] 不是对象`);
      continue;
    }
    const rec = n as Record<string, unknown>;
    const name = String(rec.name ?? '').trim();
    const pinsRaw = Array.isArray(rec.pins) ? rec.pins.map(String) : [];

    if (!name) issues.push(`nets[${i}] 缺少 name`);
    else if (netNames.has(name)) issues.push(`网络名重复：${name}`);
    else netNames.add(name);

    if (pinsRaw.length === 0) issues.push(`nets[${i}](${name}) 没有引脚`);
    // 单引脚网络：信号网络确实无意义，但"只有一个器件接 VBUS"是合法的电源入口，只记提示
    // 单引脚网络：电源/地可接受（板上只有一个器件接 VBUS 是正常的），
    // **信号网络则必须阻断**——那通常意味着某个器件有一端忘了连，
    // 实测分压器只连了一端，两个电阻各有 1 脚悬空，板上根本不能工作。
    if (pinsRaw.length === 1) {
      // **NC（未连接）网络本来就是单引脚**：模型常用 NC_xxx 标记不用到的脚，
      // 这是正确的做法，不该当成"电路不通"。实测 U1.4/U1.5 被标 NC_U1_4/NC_U1_5
      // 时被我的规则拦住，导致整个连线规划失败。
      if (/(^|_)NC(_|$)/i.test(String(name ?? '').trim())) {
        notes.push(`nets[${i}](${name}) 是 NC（未连接）标记，允许单引脚`);
      } else if (isPowerOrGroundNet(name)) {
        notes.push(`nets[${i}](${name}) 只有 1 个引脚（电源入口，可接受）`);
      } else if (/(^|_)(HIGH|LOW|TIED|PULLUP|PULLDOWN)(_|$)/i.test(String(name ?? '').trim())) {
        // 名字已经写明"接固定电平"（CE_HIGH / EN_LOW / TIED_HIGH），
        // 电气上等价于并到电源网络，但单引脚仍不是好写法。
        // 判 warning 不阻断，并在提示里给出正解。
        notes.push(
          `nets[${i}](${name}) 单引脚但名字表示接固定电平——建议直接并进 VCC/VBUS/GND 网络而不是单独建网`,
        );
      } else {
        issues.push(
          `nets[${i}](${name}) 是信号网络但只有 1 个引脚（${pinsRaw[0]}）` +
            '——多器件拓扑的中间节点必须两边都接上',
        );
      }
    }

    const valid: string[] = [];
    for (const ref of pinsRaw) {
      const hit = pinIndex.get(ref);
      if (!hit) {
        issues.push(`nets[${i}](${name}) 引用了不存在的引脚 ${ref}`);
        continue;
      }
      if (usedPins.has(ref)) {
        issues.push(`引脚 ${ref} 被多个网络引用（网络只能属于一个）`);
        continue;
      }
      usedPins.add(ref);
      valid.push(ref);
    }

    // 电气冲突：两个输出直连
    const outputs = valid.filter((r) => inferPinType(pinIndex.get(r)!.pin.name, pinIndex.get(r)!.pin.type) === 'OUTPUT');
    if (outputs.length > 1) {
      issues.push(`网络 ${name} 上有 ${outputs.length} 个输出脚直连（${outputs.join(', ')}）`);
    }

    // 电气冲突：电源与地同网
    const kinds = valid.map((r) => inferPinType(pinIndex.get(r)!.pin.name, pinIndex.get(r)!.pin.type));
    if (kinds.includes('POWER') && kinds.includes('GROUND')) {
      issues.push(`网络 ${name} 上同时有电源与地`);
    }

    nets.push({
      name,
      pins: valid,
      ...(rec.note ? { note: String(rec.note) } : {}),
    });
  }

  // 未连接的引脚提示（不是错误，但要给模型看见）
  const unconnected = [...pinIndex.keys()].filter((k) => !usedPins.has(k));

  if (issues.length > 0) return { plan: null, issues };

  return {
    plan: {
      nets,
      concerns: Array.isArray(obj.concerns) ? obj.concerns.map(String) : [],
    },
    issues: [...notes, ...(unconnected.length > 0 ? [`提示：${unconnected.length} 个引脚未被任何网络引用`] : [])],
  };
}

const SYSTEM_PROMPT = `你是硬件连接工程师。给定器件清单与它们的真实引脚，给出网络连接方案。

输出严格 JSON：
{
  "nets": [{ "name": "VCC_3V3", "pins": ["U1.8", "U1.9", "C1.1"], "note": "3.3V 电源轨" }],
  "concerns": ["你不确定的地方"]
}

硬规则：
1. pins 里的每个条目必须是形如 "REFDES.引脚号" 的字符串，且**必须来自给定引脚清单**。
   **绝对不能编造位号**：清单里没有 R1 就不能写 R1.1。位号是 D1 / R1 / C1 / U1 这类，
   但具体有哪些必须照抄清单——实测模型编了个 R1.1，而板上根本没有 R1，整轮连线作废。
2. 每个引脚最多出现在一个网络里。
3. 信号网络至少 2 个引脚；电源/地网络允许只有 1 个引脚（如板上只有一个器件接 VBUS）。
4. 不要把两个输出脚放在同一个网络；不要在同一网络里混电源与地。
5. 电源网络命名 VCC_3V3 / GND / VBUS_5V 这类；信号网络用功能名。
6. 只输出 JSON。

连接原则：
- 每个器件的电源脚接到对应电源网络，地脚接到 GND；
- 未使用的输入脚要么接电源/地，要么在 concerns 里说明；
- 去耦电容一端接电源、一端接地；
- 信号按功能连接（如 LED 的阳极经限流电阻接到驱动输出）。

**多器件拓扑必须显式声明内部节点**（最容易漏的地方）：
- 分压器（R1 上臂 + R2 下臂）：中间点要**单独成一个网络**（如 DIV_MID），
  一端接输入、中点接输出/ADC、另一端接地。**绝不能让某个电阻有一端悬空**。
- π 型滤波 / RC 滤波：电阻与电容之间的节点单独成网。
- 串联限流（LED + R）：R 的一端接电源、另一端接 LED 阳极，LED 阴极接 GND。
- 三极管/MOS 驱动：基极/栅极经电阻接控制信号，中间节点单独成网。
- **使能脚接高/接低要并到电源网络，不要单独建网**：
  LDO 的 CE/EN 接高电平 → 直接放进 VCC/VBUS 那个网络（和输入脚同一网络），
  不能写成 'CE_HIGH: ["U1.3"]' 这种只有一个脚的网络——那等于没连。
  同理 PULLUP/PULLDOWN 也要把电阻另一端并进目标电源网络。
- 真正不用的脚才写 NC（命名成 NC 或 xxx_NC），NC 允许只有 1 个引脚。

**所有器件引脚都必须出现在某个网络里**。确实不用的（NC、悬空脚）写成独立网络名
或在 concerns 里逐条说明——不允许悄悄留一个只含 1 个引脚的信号网络，
它会被 ERC 判为错误、也让板子实际不能用。`;

/** 判断一个网络名是否属于电源/地（这类允许只有 1 个引脚） */
function isPowerOrGroundNet(name: string): boolean {
  const t = String(name || '').replace(/[^A-Za-z0-9+]/g, '').toUpperCase();
  return /^(GND|AGND|DGND|PGND|EARTH|VSS|VCC|VDD|AVDD|DVDD|VDDIO|VBUS|VBAT|VSYS|VIN|VOUT|VREG|\+|\d+V\d*|3V3|5V|12V|1V8|2V5)/.test(
    t,
  );
}

export type WirerOptions = {
  maxAttempts?: number;
  onAttempt?: (n: number, issueCount: number) => void;
};

/** 把器件引脚清单压成紧凑文本给模型看 */
export function buildPinDigest(placed: PlacedPart[], spec: ProductSpec): string {
  const fnLabel = new Map(spec.functions.map((f) => [f.id, `${f.name} [${f.blockKind}]`]));
  return placed
    .map((p) => {
      const pins = p.part.pins
        .map((pin) => `${p.refdes}.${pin.number}(${pin.name || '-'}/${inferPinType(pin.name, pin.type)})`)
        .join(' ');
      return `- ${p.refdes} = ${p.part.title}（${p.part.package}，C 码 ${p.lcsc}）功能：${fnLabel.get(p.functionId) ?? p.functionId}\n  ${pins}`;
    })
    .join('\n');
}

export async function planWiring(
  provider: LlmProvider,
  spec: ProductSpec,
  placed: PlacedPart[],
  opts: WirerOptions = {},
): Promise<WiringResult> {
  // 连线是不稳定环节（模型要同时照顾位数、极性、NC 标记），
  // 3 次经常不够；实测同一条需求有时 3 次全挂、有时 1 次过。
  const maxAttempts = opts.maxAttempts ?? 5;
  const digest = buildPinDigest(placed, spec);
  let feedback = '';
  let lastRaw = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const user = `产品：${spec.name}
概述：${spec.summary}

器件与引脚（引脚格式 REFDES.编号(名称/电气类型)）：
${digest}

约束：
- 板尺寸 ${spec.structure.boardMax?.w ?? '?'}×${spec.structure.boardMax?.h ?? '?'}mm
- 供电压：${spec.metrics.find((m) => m.name.includes('voltage'))?.value ?? '未指定'}V
${feedback ? `\n上一次方案有问题，请修正：\n${feedback}` : ''}`;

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
      return { ok: false, attempts: attempt, error: `模型调用失败：${(err as Error).message}`, raw: '', issues: [] };
    }

    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    lastRaw = fenced ? fenced[1]!.trim() : start >= 0 && end > start ? text.slice(start, end + 1) : text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(lastRaw);
    } catch (err) {
      feedback = `输出不是合法 JSON：${(err as Error).message}`;
      opts.onAttempt?.(attempt, 1);
      continue;
    }

    const { plan, issues } = validateWiring(parsed, placed);
    const hardIssues = issues.filter((i) => !i.startsWith('提示：'));
    opts.onAttempt?.(attempt, hardIssues.length);

    if (plan) return { ok: true, plan, attempts: attempt };
    feedback = hardIssues.map((i) => `- ${i}`).join('\n');
  }

  return {
    ok: false,
    attempts: maxAttempts,
    error: `试了 ${maxAttempts} 次仍有电气/格式问题`,
    raw: lastRaw,
    issues: feedback.split('\n').filter(Boolean),
  };
}
