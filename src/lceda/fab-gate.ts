/**
 * 交付闸门（manufacturing gate）。
 *
 * **为什么需要**：项目原则是「宁可如实失败，不画已知短路的线」，
 * 但这条原则以前只到 eda_review 为止，没有延伸到交付。
 * eda_fab 里没有任何 DRC 检查 —— 一块「9 个未连接 + 网表不一致」的板子，
 * Agent 完全可以直接导出 Gerber 交付。
 *
 * **闸门必须在代码里，不能靠提示词劝**。
 * 项目自己的记录已经证明：playbook 写了「别原样重试」，模型照样重试。
 *
 * 判据全部用**官方 API**（唯一权威）：
 *   · pcb_Drc.check(true,false,false) 必须返回 true
 *   · pcb_Document.getRatlines() 必须为空
 *   · 网表一致性由官方 DRC 的 Netlist Error 体现，不单独查
 */

export type GateIssue = {
  code: 'DRC_FAILED' | 'DRC_UNAVAILABLE' | 'RATLINES' | 'NO_PCB';
  message: string;
  fixHint: string;
  /** 违规分类计数，仅 DRC_FAILED 有 */
  byType?: Record<string, number>;
};

export type GateResult = {
  ok: boolean;
  issues: GateIssue[];
  /** 给人看的一句话结论 */
  summary: string;
};

/** 评分函数拆出来是为了能单测：不碰编辑器，只看原始结果 */
export function judgeGate(raw: {
  pcbFound: boolean;
  drcAvailable: boolean;
  drcPassed: boolean | null;
  violations: Array<{ errorType?: string; obj1Type?: string; obj2Type?: string }>;
  ratlines: number | null;
  ratlineNets?: string[];
}): GateResult {
  const issues: GateIssue[] = [];

  if (!raw.pcbFound) {
    issues.push({
      code: 'NO_PCB',
      message: '工程里没有 PCB 文档',
      fixHint: '先 eda_pcb_sync 把原理图同步到 PCB',
    });
    return { ok: false, issues, summary: '没有 PCB，不能导出制造文件' };
  }

  // **官方 DRC 不可用时拒绝，而不是放行。**
  // 「检查不了」不等于「没问题」——以前自研 DRC 在这里兜底，
  // 给出的结论比官方松，Agent 就信了。宁可让用户看到「无法验证」。
  if (!raw.drcAvailable || raw.drcPassed === null) {
    issues.push({
      code: 'DRC_UNAVAILABLE',
      message: '官方 DRC 无法执行（PCB 文档未激活或 API 报错）',
      fixHint: '先 eda_pcb_status 确认 PCB 已打开并激活，再重试导出',
    });
  } else if (!raw.drcPassed) {
    const byType: Record<string, number> = {};
    for (const v of raw.violations) {
      const k = String(v.errorType ?? '其他');
      byType[k] = (byType[k] ?? 0) + 1;
    }
    issues.push({
      code: 'DRC_FAILED',
      message: `官方 DRC 未通过，共 ${raw.violations.length} 条违规`,
      fixHint: '运行 eda_review({scope:"pcb"}) 查看明细并逐类修复，通过后再导出',
      byType,
    });
  }

  if (raw.ratlines !== null && raw.ratlines > 0) {
    issues.push({
      code: 'RATLINES',
      message: `板上还有 ${raw.ratlines} 条飞线未布通${raw.ratlineNets?.length ? `（${raw.ratlineNets.slice(0, 5).join('/')}）` : ''}`,
      fixHint: '用 eda_pcb_route({engine:"official"}) 重新布线；GND 可以交给 eda_pcb_pour 铺铜',
    });
  }

  if (issues.length === 0) {
    // **飞线数读不到时不能说「0 飞线」**——那是把「不知道」说成「没问题」。
    // 单测抓到过：ratlines 为 null 时摘要仍写「0 飞线」。
    const ratText = raw.ratlines === null ? '飞线数未能读取' : '0 飞线';
    return { ok: true, issues: [], summary: `制造前检查通过：官方 DRC 0 违规、${ratText}` };
  }
  const parts = issues.map((i) => i.message);
  return { ok: false, issues, summary: `制造前检查未通过：${parts.join('；')}` };
}

/**
 * 在编辑器里执行采集。**是独立 .js 文件内容，由调用方用 --code-file 方式加载**，
 * 不再内嵌进模板字符串 —— 反引号/反斜杠转义的那一类 bug 从根上消失。
 * 返回原始事实，判断全部放在 Node 侧的 judgeGate 里。
 */
export const GATE_COLLECT_JS = `
const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
const board = (boards || []).find(b => b && b.pcb && b.schematic);
if (!board) return { pcbFound: false };

await eda.dmt_EditorControl.openDocument(board.pcb.uuid);
const ready = await eda.dmt_EditorControl.waitForDocumentReady(board.pcb.uuid, 20000);
if (!ready) return { pcbFound: true, drcAvailable: false, drcPassed: null, violations: [], ratlines: null };

try { await eda.pcb_Document.save(); } catch (e) {}

let drcPassed = null;
let violations = [];
let drcAvailable = true;
try {
  drcPassed = await eda.pcb_Drc.check(true, false, false);
  if (drcPassed !== true) {
    const d = await eda.pcb_Drc.checkDetailed();
    violations = (d && d.violations) || [];
  }
} catch (e) {
  drcAvailable = false;
  drcPassed = null;
}

let ratlines = null;
let ratlineNets = [];
try {
  const rl = await eda.pcb_Document.getRatlines();
  const items = (rl && rl.items) ? rl.items : [];
  ratlines = items.length;
  ratlineNets = [...new Set(items.map(it => String(it.net || '')).filter(Boolean))];
} catch (e) {}

return { pcbFound: true, drcAvailable, drcPassed, violations, ratlines, ratlineNets };
`;
