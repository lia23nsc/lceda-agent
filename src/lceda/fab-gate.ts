/**
 * 制造闸门（manufacturing gate）。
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
 *   · 原理图网表必须覆盖调用方声明的全部网络
 *
 * 第三条是实测补上的。一块 3 器件的板，7 个焊盘全部被标成 GND（输入、输出、地短接），
 * 官方 DRC 照样通过、飞线为 0 —— 因为每个网络都「只有一个点」，不需要连线。
 * 前两条判据都满足，闸门就放行了一块短路的板。
 * 而调用方明明声明了 3 个网络，原理图网表里却只有 1 个，这个矛盾就是证据。
 */

export type GateIssue = {
  code: 'DRC_FAILED' | 'DRC_UNAVAILABLE' | 'RATLINES' | 'NO_PCB' | 'NETLIST_INCOMPLETE';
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

export type GateRaw = {
  pcbFound: boolean;
  drcAvailable: boolean;
  drcPassed: boolean | null;
  violations: Array<{ errorType?: string; obj1Type?: string; obj2Type?: string }>;
  ratlines: number | null;
  ratlineNets?: string[];
  /** 原理图官方网表里的网络名；null 表示没能读取 */
  schematicNets?: string[] | null;
  /** 调用方声明的网络名 */
  declaredNets?: string[];
};

/** 评分函数拆出来是为了能单测：不碰编辑器，只看原始结果 */
export function judgeGate(raw: GateRaw): GateResult {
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

  // ---- 原理图网表必须覆盖声明的全部网络 ----
  //
  // DRC 通过 + 飞线为 0，并不能说明电路连对了：网络被并成一个时，
  // 每个「网络」都只有一个点，官方不会报任何问题。
  // 所以这里对照调用方声明的网络，看原理图网表里是不是都有。
  const declared = (raw.declaredNets ?? []).map((n) => String(n).trim()).filter(Boolean);
  const sch = raw.schematicNets;
  if (declared.length > 0 && Array.isArray(sch)) {
    const schSet = new Set(sch.map((n) => String(n).trim()));
    const missing = [...new Set(declared)].filter((n) => !schSet.has(n));
    if (missing.length > 0) {
      issues.push({
        code: 'NETLIST_INCOMPLETE',
        message:
          `原理图网表里没有这些网络：${missing.join('、')}` +
          `（声明了 ${new Set(declared).size} 个，网表里只有 ${sch.length} 个：${sch.join('、') || '无'}）`,
        fixHint:
          '连线没有达到声明的效果，很可能是多个网络被并成了一个。' +
          '用 eda_wiring 重新连线，并检查 eda_wiring 返回的 wiringVerified；' +
          '确认无误后 eda_pcb_sync 重新同步，再导出',
      });
    }
  }

  if (issues.length === 0) {
    // **飞线数读不到时不能说「0 飞线」**——那是把「不知道」说成「没问题」。
    // 单测抓到过：ratlines 为 null 时摘要仍写「0 飞线」。
    const ratText = raw.ratlines === null ? '飞线数未能读取' : '0 飞线';
    const netText = Array.isArray(sch) && declared.length > 0 ? `、原理图网表覆盖全部 ${new Set(declared).size} 个网络` : '';
    return { ok: true, issues: [], summary: `制造前检查通过：官方 DRC 0 违规、${ratText}${netText}` };
  }
  const parts = issues.map((i) => i.message);
  return { ok: false, issues, summary: `制造前检查未通过：${parts.join('；')}` };
}

/**
 * 采集第一段：PCB 侧。在编辑器里执行，只读不改。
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

/**
 * 采集第二段：原理图官方网表里的网络名。
 *
 * 必须激活原理图页才能导网表，所以和 PCB 采集分开执行——
 * 同一段脚本里来回切换文档，每次都要等就绪，实测会拖到超时。
 */
export const GATE_NETLIST_JS = `
const p = await eda.dmt_Project.getCurrentProjectInfo();
const d = (p && p.data || [])[0];
const s = d && d.schematic;
const page = s && (s.page || [])[0];
if (!page) return { nets: null };

await eda.dmt_EditorControl.openDocument(page.uuid);
await eda.dmt_EditorControl.waitForDocumentReady(page.uuid, 20000);
try { await eda.sch_Document.waitForAllDocsConsistent(); } catch (e) {}
try { await eda.sch_Document.save(); } catch (e) {}

try {
  const f = await eda.sch_ManufactureData.getNetlistFile('fabgate', 'Protel2');
  const txt = await f.text();
  const nets = [];
  const open = String.fromCharCode(40);
  for (const block of String(txt).split(open)) {
    const lines = block.split(/\\r?\\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (lines.length < 2) continue;
    const name = lines[0].replace(/\\)$/, '').trim();
    if (!name || name.indexOf('PROTEL') === 0 || name.indexOf('DESIGNATOR') === 0 || name.indexOf('[') === 0) continue;
    let hasPin = false;
    for (const ln of lines.slice(1)) {
      if (/^([A-Za-z0-9_]+)-(\\S+)/.test(ln)) { hasPin = true; break; }
    }
    if (hasPin) nets.push(name);
  }
  return { nets: nets };
} catch (e) {
  return { nets: null };
}
`;
