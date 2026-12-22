/**
 * 设计审查：原理图 ERC + PCB DRC + 可制造性 DFM，一次调用全部跑完。
 *
 * 设计意图：审查必须**内建在 agent 的流程里**，而不是让模型自己判断"看起来对不对"。
 * 模型很容易声称"保留了原有连接"而实际早就断了（实测发生过），
 * 所以把判定权交给确定性检查器，模型只负责按结论修改。
 *
 * 三个来源各自解决一类错误：
 *  · **ERC**（`runErc`）：悬空引脚、单引脚网络、输出对输出、电源短路——原理图层的电气错误
 *  · **DRC**：走编辑器里的官方 pcb_Drc（按板子自己的设计规则检查，唯一权威）。
 *    官方不可用时判 fail 并说明「PCB 未验证」，不再退回自研判据
 *  · **DFM**（`runDfm`）：嘉立创工艺能力（板厚/线宽/孔距/层数）——能不能真的造出来
 *
 * 数据来源是编辑器实时状态（`extract.ts`），所以审查结果反映的是"现在图上是啥"，
 * 而不是"模型以为画了啥"。
 */

import type { ToolContext, ToolResult } from '../agent/types.ts';
import type { Diagnostic } from '../lib/eprj3/validate.ts';
import { runErc, ercSummary } from '../kernel/checker/erc.ts';
import { analyzeReview, nextRounds, type ReviewAnalysis } from '../kernel/checker/review-analysis.ts';
import { runDfm, loadDfmTable, contextFromGeometry } from '../kernel/checker/dfm.ts';
import { extractNetlist, extractPcbGeometry } from '../lceda/extract.ts';
import { twoLayerIssue, type LayerEvidence } from '../lceda/pcb-layers.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import type { LcedaContext } from '../lceda/workflow.ts';
import { PCB_PICK_JS, PCB_PICK_RETURN_JS } from '../lceda/pcb-resolve.ts';
import { mapViolationCode, describeViolation, fixHintForCode } from '../lceda/official-drc.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  schematicUuid?: string;
  boardName?: string;
};

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function toCtx(st: EdaState): LcedaContext | null {
  if (!st.sessionId || !st.projectId || !st.schematicName || !st.pageName) return null;
  return {
    sessionId: st.sessionId,
    projectId: st.projectId,
    schematicName: st.schematicName,
    pageName: st.pageName,
    ...(st.pageUuid ? { pageUuid: st.pageUuid } : {}),
    ...(st.schematicUuid ? { schematicUuid: st.schematicUuid } : {}),
  };
}

/** 有阻塞问题的诊断 */
function blocking(diags: Diagnostic[]): Diagnostic[] {
  return diags.filter((d) => d.severity === 'error');
}

export type ReviewScope = 'sch' | 'pcb' | 'all';

export type ReviewResult = {
  scope: ReviewScope;
  verdict: 'pass' | 'warn' | 'fail';
  schematic?: {
    components: number;
    nets: number;
    pins: number;
    erc: { errors: number; warnings: number; issues: Array<{ code: string; severity: string; message: string; fixHint?: string }> };
    singlePinNets: string[];
  };
  pcb?: {
    layers: LayerEvidence;
    pads: number;
    traces: number;
    hasOutline: boolean;
    outlineSegments: number;
    drc: {
      /** official=编辑器板规 DRC（权威）/ unavailable=无法执行，PCB 未验证 */
      source?: 'official' | 'unavailable';
      errors: number;
      warnings?: number;
      issues: Array<{ code: string; severity: string; message: string; fixHint?: string }>;
      note?: string;
    };
    /** 板框缺失时 DRC 的板边检查会被跳过——必须如实说明 */
    skipped: string[];
  };
  dfm?: {
    checked: string[];
    skipped: string[];
    issues: Array<{ code: string; severity: string; message: string }>;
  };
  /** 必须修的问题，按严重度排序；空数组表示可以往下走 */
  mustFix: Array<{ area: 'sch' | 'pcb' | 'dfm'; code: string; message: string; fixHint?: string }>;
  /**
   * 模型修不了的问题（缺 API、缺外部数据）。
   * 和 `mustFix` 分开，是因为把它们混在一起会让模型徒劳地重画整张图——
   * 实测发生过：板框画不了，模型以为"重画能解决"，删掉全部器件重来，把好图毁掉。
   */
  blocked: Array<{ area: 'sch' | 'pcb' | 'dfm'; code: string; message: string; reason: string }>;
  notes: string[];
};

/**
 * 跑设计审查。
 *
 * @param input.scope 'sch' 只查原理图 / 'pcb' 只查 PCB / 'all' 两者+DFM（默认）
 */
export async function edaReview(
  input: { scope?: ReviewScope },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    const c = toCtx(st);
    if (!c) {
      return {
        ok: false,
        error: { code: 'NO_CONTEXT', message: '还没有工程上下文，先调用 eda_project' },
      };
    }
    const scope: ReviewScope = input.scope ?? 'all';
    const mustFix: ReviewResult['mustFix'] = [];
    const blocked: ReviewResult['blocked'] = [];
    const notes: string[] = [];
    const result: ReviewResult = { scope, verdict: 'pass', mustFix, blocked, notes };

    // ---------- 原理图 ----------
    if (scope === 'sch' || scope === 'all') {
      // 网络归属优先用 eda_wiring 的声明（图上 wire.net 会被编辑器合并污染）
      const intent = (ctx.session.state.design as { eda?: { intent?: { nets: Array<{ name: string; pins: string[] }> } } } | null)
        ?.eda?.intent;
      const netlist = await extractNetlist(c, intent);
      const ercDiags = runErc(netlist);
      const summary = ercSummary(ercDiags, netlist);
      const errs = blocking(ercDiags);

      const singlePin = netlist.nets.filter((n) => n.pins.length <= 1).map((n) => n.name);

      result.schematic = {
        components: netlist.stats.components,
        nets: netlist.nets.length,
        pins: netlist.allPins.length,
        erc: {
          errors: errs.length,
          warnings: ercDiags.filter((d) => d.severity === 'warning').length,
          issues: ercDiags.slice(0, 20).map((d) => ({
            code: d.code,
            severity: d.severity,
            message: d.message,
            ...(d.fixHint ? { fixHint: d.fixHint } : {}),
          })),
        },
        singlePinNets: singlePin.slice(0, 10),
      };

      if (netlist.stats.components === 0) {
        notes.push('原理图是空的（没有位号的器件）');
      }
      for (const d of errs.slice(0, 10)) {
        mustFix.push({
          area: 'sch',
          code: d.code,
          message: d.message,
          ...(d.fixHint ? { fixHint: d.fixHint } : {}),
        });
      }
      // ERC 没报但确实断路的网络也拦下来
      for (const name of singlePin.slice(0, 10)) {
        if (!errs.some((e) => e.message.includes(name))) {
          mustFix.push({
            area: 'sch',
            code: 'SCH_SINGLE_PIN_NET',
            message: `网络 ${name} 只有 1 个引脚，电路是断的`,
            fixHint: '用 eda_wiring 把这个网络的全部引脚都连上',
          });
        }
      }
      void summary;
    }

    // ---------- PCB ----------
    if (scope === 'pcb' || scope === 'all') {
      // 找 PCB
      const cli = locateCli();
      if (!cli.path) throw new Error(cli.error ?? '找不到 CLI');
      // 必须和其他工具用**同一套选板规则**：工程里常有多个 PCB1，
      // 有的没有关联原理图。审查选错板就会出现「板框画了但读不到」
      // 和「autoRouting 在没有板框的板上布不通」。
      const found = await invoke<{ pcbUuid?: string; outlineSegments?: number }>(c.sessionId, `
        ${PCB_PICK_JS}
        ${PCB_PICK_RETURN_JS}
      `, { cliPath: cli.path, timeoutMs: 90_000 });

      const pcbUuid = found.value?.pcbUuid;
      if (!pcbUuid) {
        notes.push('工程里没有 PCB 文档，跳过 PCB 与 DFM 检查');
      } else {
        const ex = await extractPcbGeometry(c, pcbUuid);
        const layerIssue = twoLayerIssue(ex.layers);
        if (layerIssue) blocked.push({area:'pcb',code:'PCB_LAYERS_BLOCKED',message:layerIssue,
          reason:'无法用双层板规则确认本板叠层与内层铜，保留官方 DRC 结果供复核'});

        // ---- DRC：**官方优先，自研兜底** ----
        //
        // 编辑器里的 `pcb_Drc` 用的就是板子自己的设计规则（JLCPCB 工艺规则集），
        // 是唯一权威。我们自研那套判据是硬编码的，反复出现
        // 「router 说过了、DRC 说不过」，修了好多轮判据对齐都只是补特例。
        //
        // 官方不可用时（文档没激活、API 报错）再退回自研，保证 review 永远有结论。
        const official = await invoke<{
          ok: boolean;
          state?: string;
          totalCount?: number;
          failedItems?: number;
          violations?: Array<Record<string, unknown>>;
          groups?: Array<{ name: string; count: number }>;
          err?: string;
        }>(c.sessionId, `
          ${PCB_PICK_JS}
          if (!pickedBoard || !pickedBoard.pcb) return { ok: false, err: '没有可用的 PCB' };
          const pu = String(pickedBoard.pcb.uuid);
          await eda.dmt_EditorControl.openDocument(pu);
          const ready = await eda.dmt_EditorControl.waitForDocumentReady(pu, 20000);
          if (!ready) return { ok: false, err: 'PCB 文档未就绪' };
          try {
            await eda.pcb_Document.save();
            const passed = await eda.pcb_Drc.check(true, false, false);
            if (passed === true) return { ok: true, state: 'passed', totalCount: 0, violations: [] };
            const d = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
            return {
              ok: true,
              state: d && d.state ? d.state : 'failed',
              totalCount: d && typeof d.totalCount === 'number' ? d.totalCount : -1,
              failedItems: d && typeof d.failedItems === 'number' ? d.failedItems : 0,
              violations: (d && d.violations) || [],
              groups: (d && d.groups) || [],
            };
          } catch (e) {
            return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 200) };
          }
        `, { cliPath: cli.path, timeoutMs: 120_000 });

        // 统一成 (code, message, fixHint) 三元组，供 mustFix 使用
        const pcbFindings: Array<{ code: string; message: string; fixHint?: string }> = [];
        let drcSource: 'official' | 'unavailable' = 'official';
        let officialNote = '';

        if (official.ok && official.value?.ok) {
          const ov = official.value;
          const seen = new Map<string, number>();
          for (const raw of ov.violations ?? []) {
            const v = raw as Parameters<typeof mapViolationCode>[0];
            const code = mapViolationCode(v);
            seen.set(code, (seen.get(code) ?? 0) + 1);
            if (pcbFindings.length < 40) {
              pcbFindings.push({ code, message: describeViolation(v), fixHint: fixHintForCode(code) });
            }
          }
          const total = typeof ov.totalCount === 'number' && ov.totalCount >= 0 ? ov.totalCount : (ov.violations?.length ?? 0);
          if (ov.failedItems && ov.failedItems > 0) {
            officialNote = `官方 DRC 有 ${ov.failedItems} 条规则未能执行完（结果可能不完整）`;
            notes.push(officialNote);
          }
          if (ov.state === 'passed' || total === 0) {
            officialNote = '官方 DRC 通过';
          }
        } else {
          // **官方 DRC 不可用时，不再退回自研，而是明确「无法验证」。**
          //
          // 原来这里会调用自研的 runDrcOnGeometry 兜底。但自研的判据是硬编码的，
          // 实测同一块板：自研说 pass 0 错误，官方说 fail 13 错误。
          // 给出一个偏松的结论，比没有结论更危险——Agent 会据此认为可以交付。
          // 「检查不了」就如实说检查不了，让调用方去把 PCB 激活后重试。
          drcSource = 'unavailable';
          const why = official.value?.err ?? official.error?.message ?? '未知原因';
          officialNote = `官方 DRC 无法执行（${why}）——**PCB 未经验证，不能据此交付**`;
          notes.push(officialNote);
          blocked.push({
            area: 'pcb',
            code: 'DRC_UNAVAILABLE',
            message: officialNote,
            reason: 'pcb_Drc.check 没有返回结果，通常是 PCB 文档未激活',
          });
        }

        const drcErrors = pcbFindings.length;
        for (const f of pcbFindings) {
          mustFix.push({ area: 'pcb', code: f.code, message: f.message, ...(f.fixHint ? { fixHint: f.fixHint } : {}) });
        }

        const skipped: string[] = [];
        if (!ex.geometry.board) skipped.push('板边间距（没有板框）');
        if (ex.geometry.lines.length === 0) skipped.push('走线间距与线宽（还没有布线）');
        if (ex.geometry.pads.length === 0) skipped.push('焊盘间距（PCB 上没有焊盘）');

        // ---- 布线完整度：板上还有几条飞线没连 ----
        //
        // **这是可制造性的底线，之前完全没查。**
        // 实测踩过：Type-C 板布完还剩 9 条飞线，而 eda_pcb_route 报 failed:0、
        // eda_review 给 verdict:pass —— 两块工具都说「没问题」，板子实际不能用。
        //
        // 判据：同一网络的焊盘必须被走线连通；只要还有飞线（ratsnest），就有未连接项。
        // 这里用「网络 → 焊盘数 vs 走线端点覆盖」粗算，宁可误报也不漏报。
        let unrouted: string[] = [];
        try {
          // 飞线要从 `pcb_Document.getRatlines()` 读（和 eda_pcb_route 同一套），
          // `pcb_PrimitiveRatline` 这个类**不存在**——别按名字猜。
          //
          // 注意：**不能用 PCB_PICK_RETURN_JS**，它自带 `return`，
          // 后面的代码永远执行不到（踩过一次，导致"读飞线失败"）。
          const rats = await invoke<{ nets: string[]; count: number; err?: string }>(c.sessionId, `
            ${PCB_PICK_JS}
            if (!pickedBoard || !pickedBoard.pcb) return { nets: [], count: -1, err: '没有可用的 PCB' };
            const pu = String(pickedBoard.pcb.uuid);
            await eda.dmt_EditorControl.openDocument(pu);
            await eda.dmt_EditorControl.waitForDocumentReady(pu, 20000);
            try {
              const rl = await eda.pcb_Document.getRatlines();
              const items = (rl && rl.items) ? rl.items : [];
              return { nets: items.map(it => String(it.net || '')).filter(Boolean), count: items.length };
            } catch (e) {
              return { nets: [], count: -1, err: String(e && e.message ? e.message : e).slice(0, 100) };
            }
          `, { cliPath: cli.path, timeoutMs: 90_000 });
          const cnt = rats.value?.count ?? -1;
          if (cnt > 0) {
            unrouted = [...new Set(rats.value?.nets ?? [])];
            mustFix.push({
              area: 'pcb',
              code: 'PCB_UNROUTED',
              message:
                `板上还有 ${cnt} 条飞线未布通` +
                (unrouted.length ? `（涉及网络：${unrouted.slice(0, 6).join('/')}）` : ''),
              fixHint:
                '这块板不能直接制造。加大板框或拉开器件间距后重跑 eda_pcb_route；' +
                '器件密集时单层布线会布不通，需要手工补线或改成双面板',
            });
          } else if (cnt < 0) {
            skipped.push('布线完整度（读飞线失败）');
          }
        } catch {
          /* 飞线 API 不可用就跳过，不假装查过了 */
          skipped.push('布线完整度（该版本没有飞线查询 API）');
        }

        result.pcb = {
          layers: ex.layers,
          pads: ex.geometry.pads.length,
          traces: ex.geometry.lines.length,
          hasOutline: ex.geometry.board !== null,
          outlineSegments: ex.outlineSegments,
          ...(unrouted.length ? { unroutedNets: unrouted } : {}),
          drc: {
            /** 检查来源：official=编辑器里的板规 DRC（权威）/ local=自研兜底 */
            source: drcSource,
            errors: drcErrors,
            issues: pcbFindings.slice(0, 20).map((f) => ({
              code: f.code,
              severity: 'error' as const,
              message: f.message,
              ...(f.fixHint ? { fixHint: f.fixHint } : {}),
            })),
            ...(officialNote ? { note: officialNote } : {}),
          },
          skipped,
        };

        // （mustFix 已在上面统一加过，这里不再重复）

        if (!ex.geometry.board) {
          blocked.push({
            area: 'pcb',
            code: 'PCB_NO_OUTLINE',
            message: 'PCB 没有板框，Gerber 缺外形层，无法下单',
            reason: '当前客户端版本板框 API 不可用（createPolygon 返回 undefined、Polyline.create 抛内部错误）。' +
              '这是环境限制，重画原理图不会有帮助——请如实告知用户需要在编辑器里手动画板框。',
          });
        }

        // ---------- DFM ----------
        if (scope === 'all') {
          const table = loadDfmTable('cn');
          if (!table) {
              notes.push('DFM 规则表未启用或缺失，未验证本地工艺规则');
          } else {
            const dfmCtx = contextFromGeometry(ex.geometry);
            const dfm = runDfm(dfmCtx, table);
            result.dfm = {
              checked: dfm.checked,
              skipped: dfm.skipped,
              issues: dfm.diagnostics.slice(0, 20).map((d) => ({
                code: d.code,
                severity: d.severity,
                message: d.message,
              })),
            };
            for (const d of blocking(dfm.diagnostics).slice(0, 10)) {
              mustFix.push({ area: 'dfm', code: d.code, message: d.message });
            }
          }
        }
      }
    }

    // ---------- 结论 ----------
    result.verdict = mustFix.length > 0 ? 'fail' : blocked.length > 0 || notes.length > 0 ? 'warn' : 'pass';

    // **「PCB 未验证」不能只算 warn。**
    //
    // 原来的规则是 mustFix 为空时，blocked 只让 verdict 降成 warn。
    // 但 DRC_UNAVAILABLE 的含义是「这块板没被检查过」，Agent 看到 warn 很可能继续往下导出。
    // 未验证的板子和验证不通过的板子一样不能交付，所以直接判 fail。
    if (blocked.some((b) => b.code === 'DRC_UNAVAILABLE' || b.code === 'PCB_LAYERS_BLOCKED')) {
      result.verdict = 'fail';
    }

    // ---- 归组分析 + 跨轮次对比 ----
    // 把平铺的 mustFix 变成「按类分组 + 哪些是修了没修好的」，
    // 否则 Agent 只能逐条修，看不出主要矛盾、也意识不到自己在原地打转。
    // 注意别和模块级函数 edaState() 重名——同名的 const 在函数后段声明会造成 TDZ，
    // 让前面第 107 行的 edaState(ctx) 调用直接报 "Cannot access before initialization"。
    const edaRec = (ctx.session.state.design as { eda?: Record<string, unknown> } | null)?.eda;
    const prevCodes = (edaRec?.reviewCodes as string[] | undefined) ?? [];
    const prevRounds = (edaRec?.reviewRounds as Record<string, number> | undefined) ?? {};
    const analysis = analyzeReview(mustFix, prevCodes, prevRounds);
    // 写回，供下一轮对比
    if (edaRec) {
      edaRec.reviewCodes = analysis.groups.map((g) => g.code);
      edaRec.reviewRounds = nextRounds(analysis, prevRounds);
    } else if (ctx.session.state.design) {
      (ctx.session.state.design as { eda?: Record<string, unknown> }).eda = {
        reviewCodes: analysis.groups.map((g) => g.code),
        reviewRounds: nextRounds(analysis, prevRounds),
      };
    }
    try {
      ctx.session.save();
    } catch {
      /* 存不下不影响本次审查结果 */
    }

    return {
      ok: true,
      data: {
        ...result,
        analysis,
        hint:
          mustFix.length > 0
            ? analysis.advice +
              '。修完再跑 eda_review 复核；**如果某一类连续几轮都还在，说明修法错了，换方向而不是重复**'
            : blocked.length > 0
              ? `可修项已清零；有 ${blocked.length} 项环境限制（blocked）修不了，如实告知用户，不要重画`
              : '审查通过，可以继续下一步',
      } satisfies ReviewResult & { hint: string; analysis: ReviewAnalysis },
    };
  } catch (err) {
    return {
      ok: false,
      error: { code: 'REVIEW_FAILED', message: (err as Error).message },
    };
  }
}
