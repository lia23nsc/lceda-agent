/**
 * 官方 DRC（`pcb_Drc.check` / `checkDetailed`）的读取与格式映射。
 *
 * **为什么要用官方的**：我们有一整套自研 DRC（`kernel/checker/drc.ts`），
 * 但它的判据是硬编码的，和板子自己的设计规则（JLCPCB 工艺规则集）脱节 ——
 * 实测反复出现「router 说过了、DRC 说不过」，修了好几轮判据对齐，
 * 每次都只是把某个特例往上补。而编辑器里的 `pcb_Drc` 用的就是板规本身，
 * 是唯一权威。
 *
 * 官方返回的 `IPCB_DrcViolation`（依据 prodocs.easyeda.com API 参考）：
 *   ruleName / errorType / layerIds / position(mil) /
 *   obj1 / obj1Type / obj2 / obj2Type / explanation /
 *   minDistance / clearance / globalIndex
 *
 * **单位坑**：`minDistance` 和 `clearance` 的单位是 **10mil**，
 * 换算成 mil 要乘 10。文档明确写了，但很容易看漏 ——
 * 实测我一度把 `clearance: 0.6` 当成 0.6mm，误判「规则被写坏」，
 * 其实它表示 6mil，完全正常。
 */

export type OfficialViolation = {
  ruleName?: string;
  errorType?: string;
  layerIds?: number[];
  position?: { x: number; y: number };
  obj1?: string;
  obj1Type?: string;
  obj2?: string;
  obj2Type?: string;
  explanation?: string;
  /** 单位 10mil */
  minDistance?: number;
  /** 单位 10mil */
  clearance?: number;
  globalIndex?: string;
};

export type OfficialDrcResult = {
  ok: boolean;
  state?: string;
  totalCount?: number;
  failedItems?: number;
  violations?: OfficialViolation[];
  groups?: Array<{ name: string; count: number }>;
  /** 读失败的原因（文档未激活、API 不可用等） */
  err?: string;
};

/** 把官方违规项映射成我们 mustFix 用的错误码 */
export function mapViolationCode(v: OfficialViolation): string {
  const t1 = String(v.obj1Type ?? '');
  const t2 = String(v.obj2Type ?? '');
  const et = String(v.errorType ?? '');
  const pair = [t1, t2].sort().join('~');

  if (/Netlist/i.test(et)) return 'DRC_NETLIST_MISMATCH';
  if (/No Connection/i.test(et)) return /Copper Region/i.test(pair) ? 'DRC_COPPER_ISLAND' : 'DRC_NO_CONNECTION';
  if (/Silkscreen/i.test(et)) return 'DRC_SILKSCREEN';
  if (/Solder Mask/i.test(et)) return 'DRC_SOLDER_MASK';
  if (/Drill/i.test(et)) return 'DRC_DRILL';

  // 间距类：看两个对象是什么
  if (/Spacing|Clearance/i.test(et)) {
    if (/Board Outline/.test(pair)) return 'DRC_BOARD_EDGE';
    if (/Slot Region/i.test(pair)) return 'DRC_SLOT_CLEARANCE';
    if (/Hole/.test(pair)) return 'DRC_HOLE_CLEARANCE';
    if (/Track~Track/.test(pair)) return 'DRC_TRACE_SPACING';
    if (/SMD Pad|TH Pad|Test Point/.test(pair) && /Track/.test(pair)) return 'DRC_PAD_TRACE';
    if (/Pad/.test(pair)) return 'DRC_PAD_SPACING';
    if (/Via/.test(pair)) return 'DRC_VIA_CLEARANCE';
    return 'DRC_SPACING';
  }
  if (/Track|Width/i.test(et)) return 'DRC_TRACE_WIDTH';
  return 'DRC_OTHER';
}

/** 10mil 单位 → mil */
export function toMil(v: number | undefined): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return v * 10;
}

/**
 * 把官方违规项转成一句人能看懂、Agent 能据以行动的话。
 *
 * 官方给的 `explanation` 常常只是规则名（如 "copperThickness1oz"），
 * 所以自己拼一句：谁、和谁、差多少、要求多少。
 */
export function describeViolation(v: OfficialViolation): string {
  const who = (t?: string, o?: string): string => {
    const type = String(t ?? '');
    const id = String(o ?? '');
    if (!type && !id) return '未知对象';
    // 对象 id 是 16 位图元 id，对 Agent 没意义，只保留类型
    return type || id.slice(0, 8);
  };
  const a = who(v.obj1Type, v.obj1);
  const b = who(v.obj2Type, v.obj2);
  const need = toMil(v.clearance);
  const got = toMil(v.minDistance);
  const at =
    v.position && Number.isFinite(v.position.x)
      ? ` @(${Math.round(v.position.x)},${Math.round(v.position.y)})`
      : '';

  const kind = String(v.errorType ?? '');
  if (/Netlist/i.test(kind)) {
    return `PCB 与原理图的网表不一致（${a} vs ${b}）——通常是原理图改了但没同步到 PCB，或漏接了连接器的某个脚`;
  }
  if (/No Connection/i.test(kind)) {
    return `${a}${at} 未连接`;
  }
  if (got !== null && need !== null) {
    return `${a} 与 ${b}${at} 间距 ${(got * 0.0254).toFixed(3)}mm，要求 ${(need * 0.0254).toFixed(3)}mm`;
  }
  return `${a} 与 ${b}${at} 违规（${v.ruleName ?? kind}）`;
}

/** 每个错误码对应的修法建议（官方 DRC 版） */
export function fixHintForCode(code: string): string {
  switch (code) {
    case 'DRC_NETLIST_MISMATCH':
      return '重新 eda_pcb_sync({resetTraces:false}) 把原理图网络同步到 PCB；若仍有差异，检查 eda_wiring 是否漏声明了连接器的某个脚（看 eda_wiring 返回的 floatingPins）';
    case 'DRC_NO_CONNECTION':
      return '这些引脚还没连上：用 eda_pcb_route({engine:"official"}) 重布，或在原理图里补上对应网络后重新 sync';
    case 'DRC_COPPER_ISLAND':
      return '定位未连接的铺铜孤岛。移除或重画相关铜区，并核查地线仍然布通。';
    case 'DRC_SLOT_CLEARANCE':
      return '核查连接器槽孔、焊盘和走线位置。若走线绕不开槽孔，给槽孔留布线禁区或换用更容易布线的封装；同封装焊盘重叠修复不处理槽孔。';
    case 'DRC_PAD_TRACE':
    case 'DRC_TRACE_SPACING':
      return '走线离焊盘/走线太近。密引脚板先 eda_pcb_rules({action:"set",preset:"fine"}) 再重布（引擎和 DRC 要用同一组数值）';
    case 'DRC_BOARD_EDGE':
      return '器件或走线超出板框：eda_pcb_outline 会自动扩到装得下全部焊盘，重新调一次即可';
    case 'DRC_PAD_SPACING':
      return '焊盘之间太近，通常是封装本身的问题：eda_pcb_fix_pads 可以修焊盘重叠；或换用 pitch 更大的封装';
    case 'DRC_HOLE_CLEARANCE':
    case 'DRC_VIA_CLEARANCE':
      return '孔/过孔离铜太近：eda_pcb_layout({engine:"cluster", gap:120}) 拉开器件后重布';
    case 'DRC_TRACE_WIDTH':
      return '线宽不满足板规：eda_pcb_rules({action:"get"}) 看当前要求，或用更大的 widthMil 重布';
    default:
      return '看 explanation 字段，或在编辑器里打开 DRC 面板定位';
  }
}