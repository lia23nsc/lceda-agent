/**
 * ERC（电气规则检查）v0。
 *
 * 只做**能从网表判定**的规则——不做"这个电路设计得对不对"这种需要领域知识的判断。
 * 每条规则都对应一个明确的 diagnostic code，可被对抗样本逐一验证。
 *
 * 规则集：
 *   ERC_UNDRIVEN_INPUT    输入脚所在网络没有任何驱动源（输出/双向/电源）
 *   ERC_OUTPUT_CONFLICT   同一网络上有两个输出脚直连
 *   ERC_POWER_SHORT       电源与地落在同一网络
 *   ERC_SINGLE_PIN_NET    网络只有一个引脚（画漏/悬空）
 *   ERC_NO_PULLUP         双向/开漏线上没有电源脚（简化判据）
 */

import type { Diagnostic } from '../../lib/eprj3/validate.ts';
import type { Net, Netlist, PinRef } from '../netlist/index.ts';

const DRIVER_TYPES = new Set(['OUTPUT', 'BIDIRECTIONAL', 'POWER']);
const POWER_TYPES = new Set(['POWER']);
const GROUND_TYPES = new Set(['GROUND']);
const OPEN_DRAIN_TYPES = new Set(['OPEN_COLLECTOR', 'OPEN_EMITTER']);

function diag(
  code: string,
  severity: Diagnostic['severity'],
  message: string,
  loc: Record<string, unknown>,
  evidence?: Record<string, unknown>,
  fixHint?: string,
): Diagnostic {
  return {
    code,
    severity,
    ruleId: 'kernel/erc',
    message,
    loc,
    ...(evidence ? { evidence } : {}),
    ...(fixHint ? { fixHint } : {}),
  };
}

function fmtPin(p: PinRef): string {
  return `${p.refdes}.${p.pinNumber}`;
}

/** 判断网络名是否像电源/地（用于补充判据） */
function nameKind(name: string): 'power' | 'ground' | 'other' {
  const n = name.toUpperCase();
  if (/^(GND|AGND|DGND|VSS|0V|GROUND)$/.test(n) || n.startsWith('GND')) return 'ground';
  if (/^(VCC|VDD|VDDIO|VBUS|VBAT|VIN|3V3|5V|12V|\d+V\d*)$/.test(n) || n.startsWith('+')) return 'power';
  return 'other';
}

export function runErc(netlist: Netlist): Diagnostic[] {
  const out: Diagnostic[] = [];

  for (const net of netlist.nets) {
    const pins = net.pins;
    const kinds = pins.map((p) => String(p.pinType).toUpperCase());

    // 1) 电源与地同网
    const hasPower = pins.some((p, i) => POWER_TYPES.has(kinds[i]!) || nameKind(p.pinName) === 'power');
    const hasGround = pins.some((p, i) => GROUND_TYPES.has(kinds[i]!) || nameKind(p.pinName) === 'ground');
    if (hasPower && hasGround) {
      out.push(
        diag(
          'ERC_POWER_SHORT',
          'error',
          `网络 ${net.name} 上同时存在电源与地：${pins.map(fmtPin).join(', ')}`,
          { net: net.name },
          { pins: pins.map(fmtPin) },
          '检查是否短路，或网络标签是否贴错',
        ),
      );
    }

    // 2) 单引脚网络
    //
    // **信号网络只有 1 个引脚基本等于电路不通**，必须算 error。
    // 之前一律判 warning，后果很严重：连线规划完全失败、每个引脚各自成网时，
    // 报告依然显示 `erc 0 error`——产物其实是废的，却看起来成功。
    // 电源/地符号单独存在是正常的，判 warning 即可。
    if (pins.length === 1) {
      const p = pins[0]!;
      const t = String(p.pinType).toUpperCase();
      // 电源/地符号单独存在完全正常 → 不报
      if (POWER_TYPES.has(t) || GROUND_TYPES.has(t)) continue;
      // 引脚类型不是电源，但网络名是电源入口（如 VBUS_5V 挂了 PASSIVE 脚）→ warning
      const powerNet = /^(GND|AGND|DGND|PGND|EARTH|VSS|VCC|VDD|AVDD|DVDD|VDDIO|VBUS|VBAT|VSYS|VIN|VOUT|VREG|\+\d|3V3|5V|12V|1V8|2V5)/i.test(
        net.name.replace(/[^A-Za-z0-9+]/g, ''),
      );
      // NC（未连接）标记：模型常用 NC_U1_4 / U1_PIN5_NC 表示"这个脚不用"，
      // 单引脚是它的正常形态，不是电路不通
      const ncNet = /(^|_)NC(_|$)/i.test(String(net.name ?? '').trim());
      // 名字写明接固定电平（CE_HIGH / EN_LOW / TIED_HIGH / PULLUP）：
      // 电气上等价于接电源，单引脚不理想但不该判 error。
      // 实测 LDO 的 CE 脚接高，模型写成 CE_HIGH 单独成网，被误判为电路不通。
      const tiedLevel = /(^|_)(HIGH|LOW|TIED|PULLUP|PULLDOWN)(_|$)/i.test(String(net.name ?? '').trim());
      const tolerated = powerNet || ncNet || tiedLevel;
      const why = powerNet
        ? '（电源入口，可接受）'
        : ncNet
          ? '（NC 未连接标记）'
          : tiedLevel
            ? '（接固定电平；建议并进电源网络）'
            : '（信号网络必须至少两端相连）';
      out.push(
        diag(
          'ERC_SINGLE_PIN_NET',
          tolerated ? 'warning' : 'error',
          `网络 ${net.name} 只有 1 个引脚：${fmtPin(p)}（${p.pinName}）${why}`,
          { net: net.name, refdes: p.refdes },
          { pin: fmtPin(p), pinType: p.pinType },
          tolerated ? '确认是否为测试点或未连接标记' : '补上这一端的连线；多器件拓扑的中间节点两边都要接',
        ),
      );
      continue;
    }

    // 3) 输入无驱动
    //
    // **电源/地网络豁免**：这类网络通常由板外引入（连接器、外部电源、
    // 稳压器输出脚被建模成 PASSIVE 等），板内自然找不到"驱动源"。
    // 实测 LED 指示灯电路里 VBUS_5V / GND 各报一次 UNDRIVEN_INPUT，
    // 全是假阳性——用户就是要从外部接 5V 进来。
    const isPowerNet = /^(GND|AGND|DGND|PGND|EARTH|VCC|VDD|AVDD|DVDD|VDDIO|VSS|VBUS|VBAT|VSYS|VIN|VOUT|VREG|\+\d|3V3|5V|12V|1V8|2V5)/i.test(
      net.name.replace(/[^A-Za-z0-9+]/g, ''),
    );
    const inputs = pins.filter((p, i) => kinds[i] === 'INPUT');
    // **无源器件之间的中间节点不判"无驱动"。**
    //
    // 踩过的坑：嘉立创把**电阻的引脚类型标成 INPUT**（C22962 实测 1:INPUT 2:INPUT），
    // 所以「看 pinType 是不是 PASSIVE」这条路走不通——电阻串到 LED 的中间节点
    // 会被判成「1 个输入脚但没有任何驱动源」，纯假阳性。
    //
    // 换用**引脚名**判断：无源器件（电阻/电容/电感/LED/二极管）的引脚名是
    // `1`/`2`/`A`/`K`/`+`/`-` 这种纯符号；有源器件（IC/MOS）的引脚名是
    // `VCC`/`EN`/`CS`/`GATE` 这种语义名。整条网络都是符号名 → 无源拓扑，豁免。
    const passiveLikePin = (name: string): boolean => /^(\d+|[A-Za-z]|\+|-)$/.test(String(name ?? '').trim());
    const allPassiveLike = pins.every((p) => passiveLikePin(p.pinName));
    const hasActiveInput = !allPassiveLike && pins.some((p, i) => kinds[i] === 'INPUT');
    if (inputs.length > 0 && !isPowerNet && hasActiveInput) {
      const drivers = pins.filter((p, i) => DRIVER_TYPES.has(kinds[i]!));
      if (drivers.length === 0) {
        out.push(
          diag(
            'ERC_UNDRIVEN_INPUT',
            'error',
            `网络 ${net.name} 有 ${inputs.length} 个输入脚但没有任何驱动源`,
            { net: net.name, refdes: inputs[0]!.refdes },
            { inputs: inputs.map(fmtPin), drivers: [] },
            '确认信号来源，或加上拉/下拉',
          ),
        );
      }
    }

    // 4) 输出对撞
    const outputs = pins.filter((p, i) => kinds[i] === 'OUTPUT');
    if (outputs.length > 1) {
      out.push(
        diag(
          'ERC_OUTPUT_CONFLICT',
          'error',
          `网络 ${net.name} 上有 ${outputs.length} 个输出脚直连：${outputs.map(fmtPin).join(', ')}`,
          { net: net.name, refdes: outputs[0]!.refdes },
          { outputs: outputs.map(fmtPin) },
          '输出不能直接并联；加隔离电阻或改用双向/开漏',
        ),
      );
    }

    // 5) 开漏/双向线无上拉
    const openDrains = pins.filter((p, i) => OPEN_DRAIN_TYPES.has(kinds[i]!));
    if (openDrains.length > 0) {
      const hasPullToPower = pins.some((p, i) => POWER_TYPES.has(kinds[i]!) || nameKind(p.pinName) === 'power');
      if (!hasPullToPower) {
        out.push(
          diag(
            'ERC_NO_PULLUP',
            'warning',
            `网络 ${net.name} 有开漏引脚 ${openDrains.map(fmtPin).join(', ')}，但网络上没有电源引脚`,
            { net: net.name, refdes: openDrains[0]!.refdes },
            { openDrain: openDrains.map(fmtPin) },
            '开漏需要一个上拉到电源的电阻（电阻会引入电源脚）',
          ),
        );
      }
    }
  }

  return out;
}

export type ErcSummary = {
  errors: number;
  warnings: number;
  byCode: Record<string, number>;
  nets: number;
  pins: number;
};

export function ercSummary(diags: Diagnostic[], netlist: Netlist): ErcSummary {
  const byCode: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const d of diags) {
    byCode[d.code] = (byCode[d.code] ?? 0) + 1;
    if (d.severity === 'error') errors++;
    else if (d.severity === 'warning') warnings++;
  }
  return { errors, warnings, byCode, nets: netlist.nets.length, pins: netlist.allPins.length };
}

export type { Net, Netlist };
