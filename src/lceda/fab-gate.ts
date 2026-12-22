import { comparePinNets, type PinNet } from './schematic-netlist.ts';
import { analyzeLayers, twoLayerIssue, READ_LAYERS_JS, type LayerReadback } from './pcb-layers.ts';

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
  code: 'DRC_FAILED' | 'DRC_UNAVAILABLE' | 'RATLINES' | 'NO_PCB' | 'NETLIST_INCOMPLETE' | 'NETLIST_UNAVAILABLE' | 'RATLINES_UNAVAILABLE' | 'PCB_NETLIST_UNAVAILABLE' | 'PCB_NETLIST_MISMATCH' | 'PCB_LAYERS_BLOCKED';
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
  layers?: LayerReadback;
  pcbFound: boolean;
  drcAvailable: boolean;
  drcPassed: boolean | null;
  violations: Array<{ errorType?: string; obj1Type?: string; obj2Type?: string }>;
  ratlines: number | null;
  ratlineNets?: string[];
  schematicNets: PinNet[] | null;
  pcbNets: PinNet[] | null;
  declaredNets: PinNet[];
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

  const layerIssue = twoLayerIssue(analyzeLayers(raw.layers ?? {}));
  if (layerIssue) issues.push({ code:'PCB_LAYERS_BLOCKED', message:layerIssue, fixHint:'请单独核验叠层、内层铜和过孔跨度' });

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

  if (raw.ratlines === null || !Number.isInteger(raw.ratlines) || raw.ratlines < 0) {
    issues.push({
      code: 'RATLINES_UNAVAILABLE',
      message: '无法确认 PCB 飞线数量',
      fixHint: '检查目标 PCB 是否已激活，重新读取飞线后再导出',
    });
  } else if (raw.ratlines > 0) {
    issues.push({
      code: 'RATLINES',
      message: `板上还有 ${raw.ratlines} 条飞线未布通${raw.ratlineNets?.length ? `（${raw.ratlineNets.slice(0, 5).join('/')}）` : ''}`,
      fixHint: '用 eda_pcb_route({engine:"official"}) 重新布线；GND 可以交给 eda_pcb_pour 铺铜',
    });
  }

  if (!raw.schematicNets || raw.declaredNets.length === 0) {
    issues.push({
      code: 'NETLIST_UNAVAILABLE',
      message: '缺少声明网表或无法读取原理图官方网表',
      fixHint: '确认目标图页与完整设计声明，再回读官方网表',
    });
  } else {
    const differences = comparePinNets(raw.declaredNets, raw.schematicNets);
    if (differences.length) {
      issues.push({
        code: 'NETLIST_INCOMPLETE',
        message: differences.slice(0, 8).join('、'),
        fixHint: '用 eda_wiring 修复连接，核对官方网表后再同步 PCB',
      });
    }
  }
  if (!raw.pcbNets) {
    issues.push({
      code: 'PCB_NETLIST_UNAVAILABLE',
      message: '无法读取 PCB 焊盘网络',
      fixHint: '确认目标 PCB 已就绪并完成同步，再读取器件与焊盘网络',
    });
  } else {
    const differences = comparePinNets(raw.declaredNets, raw.pcbNets);
    if (differences.length) {
      issues.push({
        code: 'PCB_NETLIST_MISMATCH',
        message: differences.slice(0, 8).join('、'),
        fixHint: '将已验证的原理图重新同步到当前 PCB，核查焊盘归属后再布线',
      });
    }
  }
  if (issues.length === 0) {
    return { ok: true, issues, summary: '制造前检查通过：官方 DRC 通过、0 飞线、原理图和 PCB 焊盘网表逐引脚一致' };
  }
  const parts = issues.map((i) => i.message);
  return { ok: false, issues, summary: `制造前检查未通过：${parts.join('；')}` };
}

/**
 * 采集第一段：PCB 侧。在编辑器里执行，只读不改。
 * 返回原始事实，判断全部放在 Node 侧的 judgeGate 里。
 */
export const GATE_COLLECT_JS = `
await eda.dmt_EditorControl.openDocument(pcbUuid);
const ready = await eda.dmt_EditorControl.waitForDocumentReady(pcbUuid, 20000);
if (!ready || (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid !== pcbUuid) {
  return { pcbFound: true, drcAvailable: false, drcPassed: null, violations: [], ratlines: null };
}
const layers = ${READ_LAYERS_JS};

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
  if (!Array.isArray(rl?.items)) throw new Error('飞线数据不可用');
  const items = rl.items;
  ratlines = items.length;
  ratlineNets = [...new Set(items.map(it => String(it.net || '')).filter(Boolean))];
} catch (e) {}

let pcbNets = null;
try {
  const comps = await eda.pcb_PrimitiveComponent.getAll();
  const pads = await eda.pcb_PrimitivePad.getAll();
  if (!Array.isArray(comps) || !Array.isArray(pads)) throw new Error('焊盘数据不可用');
  const owners = comps.filter(c => c?.primitiveId && c?.designator)
    .sort((a, b) => String(b.primitiveId).length - String(a.primitiveId).length);
  const byNet = new Map();
  for (const pad of pads) {
    const owner = owners.find(c => String(pad.primitiveId || '').startsWith(String(c.primitiveId)));
    const number = String(pad.padNumber ?? '').trim();
    if (!owner || !number) continue;
    const net = String(pad.net ?? '');
    const pins = byNet.get(net) || [];
    pins.push(String(owner.designator) + '.' + number);
    byNet.set(net, pins);
  }
  pcbNets = [...byNet].map(([name, pins]) => ({ name, pins }));
} catch (e) {}

return { pcbFound: true, layers, drcAvailable, drcPassed, violations, ratlines, ratlineNets, pcbNets };
`;
