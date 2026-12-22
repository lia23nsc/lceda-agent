/**
 * eda_pcb_rules：读取 / 切换 PCB 设计规则（线宽、间距、过孔）。
 *
 * **为什么要这个工具**：
 * 官方自动布线引擎（`pcb_Document.startAutoRouting` 的极速模式）用 `engineConfig`
 * 控制布线线宽/间距，但 **DRC 检查的是板子自己的设计规则**。两者不一致就会出现：
 *
 *   引擎按 6mil 布通 100%（作业日志：width tiers 5/6，clr 6/6）
 *   → DRC 仍按板规 10mil 检查 → 报 DRC_PAD_TRACE × 10
 *
 * 实测 Type-C 板正是如此。所以「细线工艺」必须**两边一起改**：
 * engineConfig 给引擎、设计规则给 DRC。本工具负责后者。
 *
 * 规则结构（`pcb_Drc.getCurrentRuleConfiguration()`）：
 *   config.Physics.Track.copperThickness1oz.form.data["1"].defaultValue   线宽 mm
 *   config.Physics['Via Size'].viaSize.form.{viaOuterdiameterMin, viaInnerdiameterMin}
 *   config.Spacing['Safe Spacing'].copperThickness1oz.tables["1"].content   下三角间距矩阵 mm
 *     —— content[i][j]：row[i] 与 column[j] 的最小间距（i >= j 的下三角，0 行 0 列起）
 *
 * 单位全是 **mm**（不是 mil）。嘉立创工艺下限：线宽/间距 0.127mm(5mil)、过孔外径 0.5 / 孔径 0.3。
 */
import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import { TWO_LAYER_GUARD_JS } from '../lceda/pcb-layers.ts';
import { toolFailure } from './tool-error.ts';

// 与其它 eda-*.ts 模块相同的约定：各自持有私有 EdaState / edaState / cliPath。
// （踩过：曾以为有共享的 eda-shared.ts，实际不存在——写跨模块引用前先 grep。）
type EdaState = { sessionId?: string };

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

/** 工艺档位。数值单位 mm，全部 >= 嘉立创标准工艺下限 */
export type RulePreset = 'standard' | 'fine' | 'ultrafine';

export const RULE_PRESETS: Record<RulePreset, { label: string; width: number; spacing: number; viaOuter: number; viaHole: number }> = {
  /** 嘉立创默认：10mil 线 / 6mil 间距 */
  standard: { label: '标准', width: 0.254, spacing: 0.1524, viaOuter: 0.6, viaHole: 0.3 },
  /** 细线：6/6mil —— Type-C、0.5mm pitch 这类密引脚封装用 */
  fine: { label: '细线 6/6mil', width: 0.1524, spacing: 0.1524, viaOuter: 0.6, viaHole: 0.3 },
  /** 超细：5/5mil —— 嘉立创工艺下限，只建议密脚 IC 扇出用，整板用要加钱 */
  ultrafine: { label: '超细 5/5mil（工艺下限）', width: 0.127, spacing: 0.127, viaOuter: 0.5, viaHole: 0.3 },
};

/** 与 Agent 无关的纯逻辑：给定规则对象 + 档位，算出摘要（可单测，不碰编辑器） */
export function summarizeRuleConfig(rc: unknown): {
  widthMm: number | null;
  viaOuterMinMm: number | null;
  viaHoleMinMm: number | null;
  trackTrackMm: number | null;
  trackPadMm: number | null;
} {
  // **两种入参形状都认**：`{ config: {...} }`（getCurrentRuleConfiguration 的返回）
  // 或裸的 `{ Physics, Spacing, ... }`（即它的 .config）。
  // 踩过：get 分支传前者、set 分支传后者，同一个函数取不到值却静默返回 null ——
  // 表面看是「规则没生效」，其实是取错了层级。让函数自己兼容，比让调用方记住该传哪种可靠。
  const outer = rc as { config?: Record<string, unknown> } | null;
  const cfg = (outer?.config ?? outer) as Record<string, unknown> | null | undefined;
  const physics = cfg?.Physics as Record<string, Record<string, Record<string, unknown>>> | undefined;
  const track = physics?.Track?.copperThickness1oz as { form?: { data?: Record<string, { defaultValue?: number }> } } | undefined;
  const via = physics?.['Via Size']?.viaSize as { form?: { viaOuterdiameterMin?: number; viaInnerdiameterMin?: number } } | undefined;
  const spacing = cfg?.Spacing as Record<string, Record<string, Record<string, unknown>>> | undefined;
  const cs = spacing?.['Safe Spacing']?.copperThickness1oz as { tables?: Record<string, { content?: number[][] }> } | undefined;
  const m = cs?.tables?.['1']?.content;
  return {
    widthMm: track?.form?.data?.['1']?.defaultValue ?? null,
    viaOuterMinMm: via?.form?.viaOuterdiameterMin ?? null,
    viaHoleMinMm: via?.form?.viaInnerdiameterMin ?? null,
    trackTrackMm: m?.[0]?.[0] ?? null,
    trackPadMm: m?.[1]?.[0] ?? null,
  };
}

/** 档位 → 嘉立创工艺校验（纯函数）。返回错误文案数组，空数组表示合法 */
export function validatePreset(p: { width: number; spacing: number; viaOuter: number; viaHole: number }): string[] {
  const errs: string[] = [];
  if (p.width < 0.127 - 1e-6) errs.push(`线宽 ${p.width}mm 低于嘉立创下限 0.127mm(5mil)`);
  if (p.spacing < 0.127 - 1e-6) errs.push(`间距 ${p.spacing}mm 低于嘉立创下限 0.127mm(5mil)`);
  if (p.viaOuter < 0.5 - 1e-6) errs.push(`过孔外径 ${p.viaOuter}mm 低于嘉立创下限 0.5mm`);
  if (p.viaHole < 0.3 - 1e-6) errs.push(`过孔孔径 ${p.viaHole}mm 低于嘉立创下限 0.3mm`);
  return errs;
}

export async function edaPcbRules(
  input: { action?: 'get' | 'set'; preset?: RulePreset },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '还没有工程上下文，先调用 eda_project' } };
    }
    const cli = cliPath();
    const action = input.action ?? 'get';

    if (action === 'get') {
      const r = await invoke<Record<string, unknown>>(
        st.sessionId,
        `const rc = await eda.pcb_Drc.getCurrentRuleConfiguration();
         return { name: await eda.pcb_Drc.getCurrentRuleConfigurationName(), config: rc && rc.config };`,
        { cliPath: cli, timeoutMs: 60_000 },
      );
      const rc = r.value ?? {};
      const s = summarizeRuleConfig(rc);
      const mil = (mm: number | null): string | null => (mm === null ? null : (mm / 0.0254).toFixed(1));
      return {
        ok: true,
        data: {
          ruleSet: (rc as { name?: string }).name ?? null,
          trackWidth: { mm: s.widthMm, mil: mil(s.widthMm) },
          via: { outerMinMm: s.viaOuterMinMm, holeMinMm: s.viaHoleMinMm },
          spacing: { trackTrackMm: s.trackTrackMm, trackPadMm: s.trackPadMm, trackTrackMil: mil(s.trackTrackMm), trackPadMil: mil(s.trackPadMm) },
          availablePresets: Object.entries(RULE_PRESETS).map(([k, v]) => ({ id: k, label: v.label, widthMil: (v.width / 0.0254).toFixed(0), spacingMil: (v.spacing / 0.0254).toFixed(0) })),
          hint:
            'DRC 按这里的规则检查。要用细线工艺布线（Type-C / 0.5mm pitch），必须先 eda_pcb_rules({action:"set",preset:"fine"})，' +
            '再 eda_pcb_route —— 只改布线参数不改规则，DRC 会照样报 DRC_PAD_TRACE。',
        },
      };
    }

    // ---- set ----
    const preset = input.preset ?? 'fine';
    const p = RULE_PRESETS[preset];
    if (!p) {
      return { ok: false, error: { code: 'INVALID_PRESET', message: `未知档位 ${preset}`, fixHint: `可用：${Object.keys(RULE_PRESETS).join(' / ')}` } };
    }
    const bad = validatePreset(p);
    if (bad.length > 0) {
      return { ok: false, error: { code: 'PRESET_BELOW_FAB_MIN', message: bad.join('；'), fixHint: '不能用低于板厂工艺下限的规则，会无法生产' } };
    }

    const r = await invoke<{ ok: boolean; name: string; after: unknown; err?: string }>(
      st.sessionId,
      `${TWO_LAYER_GUARD_JS}
       const rc = await eda.pcb_Drc.getCurrentRuleConfiguration();
       if (!rc || !rc.config) return { ok: false, name: '', after: null, err: '读不到设计规则' };
       const W = ${p.width}, S = ${p.spacing}, VO = ${p.viaOuter}, VH = ${p.viaHole};
       const cfg = rc.config;
       // 线宽
       const tr = cfg.Physics && cfg.Physics.Track && cfg.Physics.Track.copperThickness1oz;
       if (tr && tr.form && tr.form.data && tr.form.data['1']) tr.form.data['1'].defaultValue = W;
       // 过孔
       const vs = cfg.Physics && cfg.Physics['Via Size'] && cfg.Physics['Via Size'].viaSize;
       if (vs && vs.form) { vs.form.viaOuterdiameterMin = VO; vs.form.viaInnerdiameterMin = VH; }
       // 间距矩阵：只动铜对（前 6 行列：Track/SMD Pad/TH Pad/测试点/Via），下三角全填 S
       const cs = cfg.Spacing && cfg.Spacing['Safe Spacing'] && cfg.Spacing['Safe Spacing'].copperThickness1oz;
       let cells = 0;
       if (cs && cs.tables && cs.tables['1'] && cs.tables['1'].content) {
         const m = cs.tables['1'].content;
         for (let i = 0; i < 6 && i < m.length; i++) {
           for (let j = 0; j <= i && j < m[i].length; j++) {
             if (i === 0 && j === 0) { m[i][j] = S; cells++; continue; } // Track-Track
             m[i][j] = S; cells++;
           }
         }
       }
       // **入参是 config，不是整个 {config, name}**（官方示例）。
       // 踩过：传整个对象 → 覆写失败且不报错，回读 config 为 undefined。
       const wrote = await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg);
       if (wrote !== true) return { ok: false, name: '', after: null, err: 'overwriteCurrentRuleConfiguration 返回 ' + JSON.stringify(wrote) };
       // 规则写入后回读是**异步**的：立刻读可能拿到空 config，等一下再读
       let after = null;
       for (let i = 0; i < 6; i++) {
         await new Promise((res) => eda.sys_Timer.setTimeoutTimer('rr-' + i, 400, res));
         const c = await eda.pcb_Drc.getCurrentRuleConfiguration();
         if (c && c.config && c.config.Physics) { after = c; break; }
       }
       if (!after) return { ok: false, name: '', after: null, err: '覆写后回读不到规则配置（等了 2.4s）' };
       return { ok: true, name: await eda.pcb_Drc.getCurrentRuleConfigurationName(), cells, after: after.config };`,
      { cliPath: cli, timeoutMs: 90_000 },
    );
    const v = r.value;
    if (!v?.ok) {
      return {
        ok: false,
        error: {
          code: 'RULE_SET_FAILED',
          message: (v?.err as string) ?? '规则覆写失败',
          fixHint: '确认 PCB 文档已打开并激活（eda_pcb_sync 后再试）。注意：规则是跟着当前激活的 PCB 文档走的',
        },
      };
    }
    const s = summarizeRuleConfig(v.after);
    const mil = (mm: number | null): string | null => (mm === null ? null : (mm / 0.0254).toFixed(1));
    // **回读校验**：写进去的线宽必须真的变了，否则不算成功
    // （第一版就是漏了这步：覆写失败却返回「规则已切到细线」，引擎仍按 10mil 布线）
    const okWidth = s.widthMm !== null && Math.abs(s.widthMm - p.width) < 1e-6;
    if (!okWidth) {
      return {
        ok: false,
        error: {
          code: 'RULE_NOT_APPLIED',
          message: `规则覆写后回读线宽为 ${s.widthMm}mm，期望 ${p.width}mm —— 没有生效`,
          fixHint: '规则可能被系统配置保护或文档未激活。确认 PCB 文档是当前激活页（eda_pcb_sync / eda_pcb_outline 之后），再重试',
        },
      };
    }
    return {
      ok: true,
      data: {
        preset,
        label: p.label,
        ruleSet: v.name,
        now: {
          trackWidthMil: mil(s.widthMm),
          viaOuterMinMm: s.viaOuterMinMm,
          viaHoleMinMm: s.viaHoleMinMm,
          trackTrackMil: mil(s.trackTrackMm),
          trackPadMil: mil(s.trackPadMm),
        },
        hint:
          `规则已切到「${p.label}」。DRC 现在按这组数值检查。` +
          (preset === 'ultrafine' ? '这是工艺下限，整板使用可能加钱，建议只用于密脚区域。' : '') +
          '下一步 eda_pcb_route 布线，布完 eda_review 复核。',
      },
    };
  } catch (err) {
    return toolFailure(err, 'PCB_RULES_FAILED');
  }
}
