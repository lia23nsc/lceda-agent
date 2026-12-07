/**
 * 自修复：拿 ERC 的诊断结果，让模型改连线，再验一遍。
 *
 * 这是 agent 闭环的最后一环——
 * 前面几步是"生成 → 发现问题"，这一步是"**按问题自己修**"。
 *
 * 三条纪律：
 *  1. 只给模型**它自己能改的东西**（网络表），不给它改工程结构的能力；
 *  2. 每次修复都要重新过 validateWiring + ERC，不能"改完就算好"；
 *  3. 有上限（默认 3 轮），修不好就如实报告并停在当前状态，不无限重试。
 */

import type { LlmProvider } from '../agent/types.ts';
import type { Diagnostic } from '../lib/eprj3/validate.ts';
import type { ProductSpec } from '../ir/spec.ts';
import type { PlacedPart, WiringPlan, WiringResult } from './wirer.ts';
import { validateWiring, buildPinDigest } from './wirer.ts';

/** 只保留"与连线有关"的诊断，电源/DRC 之类不在本步修 */
export function ercDiagnosticsForRepair(diags: Diagnostic[]): Diagnostic[] {
  const repairable = new Set([
    'ERC_UNDRIVEN_INPUT',
    'ERC_OUTPUT_CONFLICT',
    'ERC_SINGLE_PIN_NET',
    'ERC_NO_PULLUP',
    'ERC_POWER_SHORT',
  ]);
  return diags.filter((d) => repairable.has(d.code));
}

function fmtCurrentPlan(plan: WiringPlan): string {
  return plan.nets.map((n) => `  { "name": "${n.name}", "pins": [${n.pins.map((p) => `"${p}"`).join(', ')}] }`).join('\n');
}

const SYSTEM_PROMPT = `你是硬件连接工程师，正在**修改一份已有的网络方案**。

输入会给你：器件引脚清单、当前网络方案、以及电气检查（ERC）报出的问题。
你的任务是输出**修正后的完整网络方案**（不是补丁，是全文）。

输出严格 JSON：
{
  "nets": [{ "name": "VCC_3V3", "pins": ["U1.1", "C1.1"], "note": "..." }],
  "concerns": ["仍不确定的地方"]
}

硬规则：
1. pins 必须来自给定引脚清单，形如 "REFDES.编号"。
2. 每个引脚最多出现在一个网络里。
3. 信号网络 ≥2 个引脚；电源/地网络允许 1 个。
4. 不要把两个输出放同一网络；不要在同一网络混电源与地。
5. **优先修 ERC 指出的问题**，不要顺手改无关网络。
6. 只输出 JSON。`;

export type RepairOptions = {
  maxAttempts?: number;
  onAttempt?: (n: number, issueCount: number) => void;
};

/** 基于 ERC 诊断修复连线方案 */
export async function repairWiring(
  provider: LlmProvider,
  spec: ProductSpec,
  placed: PlacedPart[],
  current: WiringPlan,
  ercDiags: Diagnostic[],
  opts: RepairOptions = {},
): Promise<WiringResult> {
  const maxAttempts = opts.maxAttempts ?? 2;
  const digest = buildPinDigest(placed, spec);

  const problemText = ercDiags
    .map((d) => `- [${d.code}] ${d.severity}: ${d.message}${d.loc?.net ? `（网络 ${d.loc.net}）` : ''}`)
    .join('\n');

  let feedback = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const user = `产品：${spec.name}

器件与引脚：
${digest}

当前网络方案（JSON）：
{
"nets": [
${fmtCurrentPlan(current)}
]
}
${current.concerns.length ? `\n上次遗留的不确定项：\n${current.concerns.map((c) => `- ${c}`).join('\n')}` : ''}

电气检查报出的问题（必须修复）：
${problemText}
${feedback ? `\n上一次修正仍不满足要求：\n${feedback}` : ''}`;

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
    const raw = fenced ? fenced[1]!.trim() : start >= 0 && end > start ? text.slice(start, end + 1) : text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      feedback = `输出不是合法 JSON：${(err as Error).message}`;
      opts.onAttempt?.(attempt, 1);
      continue;
    }

    const { plan, issues } = validateWiring(parsed, placed);
    const hard = issues.filter((i) => !i.startsWith('提示：'));
    opts.onAttempt?.(attempt, hard.length);

    if (plan) return { ok: true, plan, attempts: attempt };
    feedback = hard.map((i) => `- ${i}`).join('\n');
  }

  return {
    ok: false,
    attempts: maxAttempts,
    error: `修复 ${maxAttempts} 次仍未通过结构校验`,
    raw: '',
    issues: feedback.split('\n').filter(Boolean),
  };
}
