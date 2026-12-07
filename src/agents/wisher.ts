/**
 * wisher：把一句话需求翻译成可校验的 ProductSpec。
 *
 * 这是 agent 的第一处"智能"：它不看代码、不猜格式，只做一件事——
 * 把自然语言收敛到一个**强约束的 JSON**，然后由 `validateSpec` 判定可用不可用。
 *
 * 三条纪律：
 *  1. 模型只产出 JSON，不产出解释性长文；
 *  2. 校验不过就带着**具体错误**重试（最多 3 次），不是盲目重试；
 *  3. 推断值必须带 `assumed` + `basis`，让人能逐条推翻。
 */

import { validateSpec, type ProductSpec, type SpecDiagnostic } from '../ir/spec.ts';
import type { LlmProvider } from '../agent/types.ts';

export type WishResult =
  | { ok: true; spec: ProductSpec; attempts: number; diagnostics: SpecDiagnostic[] }
  | { ok: false; attempts: number; diagnostics: SpecDiagnostic[]; raw: string; error: string };

const SYSTEM_PROMPT = `你是硬件需求分析师。把用户的一句话产品构想翻译成一个 JSON 规格，不要输出任何解释文字。

输出必须严格符合以下结构（字段名不能改）：

{
  "version": "0.1.0-draft",
  "id": "小写短横线标识",
  "name": "产品名",
  "summary": "一句话概述",
  "functions": [{ "id": "f-xxx", "name": "...", "blockKind": "power_ldo|power_dcdc|power_battery|mcu|usb|led_indicator|button|sensor|radio|level_shift|esd_protection|other", "description": "...", "required": true, "fixedLcsc": "可选：用户点名的 C 码" }],
  "metrics": [{ "id": "m-xxx", "name": "指标名(英文snake_case)", "value": 数值, "unit": "单位", "tolerance": { "min": 数值 或 "max": 数值 或 "pct": 数值 }, "priority": "must|should|nice", "assumed": true, "basis": "推断依据" }],
  "interfaces": [{ "id": "i-xxx", "name": "...", "kind": "power_input|usb|header|rf|audio|debug|other", "params": {} }],
  "structure": { "boardMax": { "w": 数值mm, "h": 数值mm }, "mountingHoles": { "count": 数值, "diameterMm": 数值 }, "maxHeightMm": 数值, "connectorsOnEdge": true },
  "process": { "layers": 2, "thicknessMm": 1.6, "copperOz": 1, "finish": "HASL_LEAD_FREE", "assembly": true },
  "cost": { "targetCny": 数值, "quantity": 数值, "allowOverBudget": false },
  "assumptions": ["推断项1", "推断项2"],
  "openQuestions": ["未决问题1"]
}

硬规则：
1. **每条 metric 必须有 tolerance**（min 或 max 或 pct），没有容差的指标无法校验。
2. 凡是用户没明说、由你推断的数值，必须标 "assumed": true 并在 "basis" 里写清依据。
3. functions 的 id 不能重复；至少 1 个功能块。

   **用户点名的器件必须锁进 fixedLcsc，且每个器件一个功能块。**
   需求里出现 "C9900012741" 这种立创 C 码时：
   - 为**每一个**点名的 C 码单独生成一个功能块（不能合并、不能漏）
   - 该功能块的 fixedLcsc 填那个 C 码
   - blockKind 按它的用途推断（稳压 → power_ldo，电容 → other，LED → led_indicator）
   例：「LDO 用 C9900012741，输入电容 C9900014224，输出电容 C9900012828」
   → 3 个功能块，分别锁 C9900012741 / C9900014224 / C9900012828。
   点名的器件后续不许被替换成别的型号，用户的选择优先于成本与库存优化。
4. layers 只能是 2/4/6；process 与 cost 必填。
5. 只输出 JSON，不要 markdown 代码块标记。`;

/** 从模型输出里提取 JSON（容忍 ```json 包裹与前后废话） */
export function extractJson(text: string): string {
  const t = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fenced) return fenced[1]!.trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return t.slice(start, end + 1);
  return t;
}

export type WishOptions = {
  maxAttempts?: number;
  onAttempt?: (attempt: number, errorCount: number) => void;
};

export async function wishToSpec(
  provider: LlmProvider,
  request: string,
  opts: WishOptions = {},
): Promise<WishResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  let lastRaw = '';
  let lastDiags: SpecDiagnostic[] = [];

  let feedback = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const userContent = feedback
      ? `需求：${request}\n\n上一次输出没有通过校验，错误如下，请修正后重新输出完整 JSON：\n${feedback}`
      : `需求：${request}`;

    let text: string;
    try {
      const res = await provider.complete(
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        [],
      );
      text = res.content;
    } catch (err) {
      return {
        ok: false,
        attempts: attempt,
        diagnostics: lastDiags,
        raw: lastRaw,
        error: `模型调用失败：${(err as Error).message}`,
      };
    }

    lastRaw = extractJson(text);

    let parsed: unknown;
    try {
      parsed = JSON.parse(lastRaw);
    } catch (err) {
      lastDiags = [
        {
          code: 'SPEC_NOT_JSON',
          severity: 'error',
          path: '$',
          message: `输出不是合法 JSON：${(err as Error).message}`,
        },
      ];
      feedback = lastDiags.map((d) => `- [${d.code}] ${d.path}: ${d.message}`).join('\n');
      opts.onAttempt?.(attempt, lastDiags.length);
      continue;
    }

    const diags = validateSpec(parsed);
    const errors = diags.filter((d) => d.severity === 'error');
    opts.onAttempt?.(attempt, errors.length);

    if (errors.length === 0) {
      return { ok: true, spec: parsed as ProductSpec, attempts: attempt, diagnostics: diags };
    }

    lastDiags = diags;
    feedback = errors.map((d) => `- [${d.code}] ${d.path}: ${d.message}`).join('\n');
  }

  return {
    ok: false,
    attempts: maxAttempts,
    diagnostics: lastDiags,
    raw: lastRaw,
    error: `试了 ${maxAttempts} 次仍未通过校验`,
  };
}
