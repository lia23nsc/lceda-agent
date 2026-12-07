/**
 * Spec IR：自然语言需求被编译成的第一个结构化产物。
 *
 * 设计原则（见 docs/00-可行性分析.md 判断一）：
 *   - 凡是能被选型/校验消费的信息，必须是数值 + 单位 + 容差，不能是自由文本；
 *   - 允许 LLM 推断缺省值，但必须标 assumed + basis，供人审阅时推翻；
 *   - 没有容差的指标 = 无法判定 = 直接判 SPEC_METRIC_INCOMPLETE。
 *
 * 本文件不依赖第三方库，手写运行时校验，保证零安装即可运行。
 */

export type Priority = 'must' | 'should' | 'nice';

export type Tolerance = {
  /** 绝对下限 */
  min?: number;
  /** 绝对上限 */
  max?: number;
  /** 相对容差（百分比，如 5 表示 ±5%） */
  pct?: number;
};

/** 一条可度量的指标 */
export type MetricReq = {
  id: string;
  /** 指标名，如 battery_life / input_voltage / board_cost */
  name: string;
  value: number;
  unit: string;
  tolerance?: Tolerance;
  priority: Priority;
  /** 是否为推断值 */
  assumed?: boolean;
  /** 推断依据（引用模板/数据手册/经验值） */
  basis?: string;
};

/** 功能块需求 */
export type FunctionReq = {
  id: string;
  name: string;
  /** 功能类别，决定选用哪个拓扑模板 */
  blockKind:
    | 'power_ldo'
    | 'power_dcdc'
    | 'power_battery'
    | 'mcu'
    | 'usb'
    | 'led_indicator'
    | 'button'
    | 'sensor'
    | 'radio'
    | 'level_shift'
    | 'esd_protection'
    | 'other';
  description: string;
  required: boolean;
  /**
   * 用户**明确指定**的器件 C 码。
   *
   * 需求里写了「LDO 用 C9900012741」这种时，必须原样锁进这里：
   *  - architect 不再为该功能块做选型，直接用这个 C 码
   *  - 选不出来/池里没有也不许替换成别的料
   *
   * 踩过的坑：用户点名 3 个 C 码，Spec 只生成 1 个功能块，architect 还把
   * LDO 换成了另一个型号——用户的选择被静默丢弃了。
   */
  fixedLcsc?: string;
};

/** 对外接口需求 */
export type InterfaceReq = {
  id: string;
  name: string;
  kind: 'power_input' | 'usb' | 'header' | 'rf' | 'audio' | 'debug' | 'other';
  /** 关键参数，如电压/位数/频率 */
  params: Record<string, number | string>;
};

/** 结构约束 */
export type StructureReq = {
  /** 板子最大尺寸（mm） */
  boardMax?: { w: number; h: number };
  mountingHoles?: { count: number; diameterMm: number };
  maxHeightMm?: number;
  /** 连接器是否要求靠板边 */
  connectorsOnEdge?: boolean;
};

/** 工艺约束 */
export type ProcessReq = {
  layers: 2 | 4 | 6;
  thicknessMm: number;
  copperOz: number;
  finish: 'HASL' | 'HASL_LEAD_FREE' | 'ENIG' | 'OSP';
  /** 是否需要 SMT 贴片 */
  assembly: boolean;
};

/** 成本约束 */
export type CostReq = {
  /** 目标 BOM 成本（人民币，单件，按 quantity 摊） */
  targetCny: number;
  quantity: number;
  allowOverBudget?: boolean;
};

export type EnvironmentReq = {
  tempMinC?: number;
  tempMaxC?: number;
  ipRating?: string;
};

/** 产品规格：需求的唯一基線 */
export type ProductSpec = {
  /** 规格版本；冻结后只读 */
  version: string;
  id: string;
  name: string;
  summary: string;
  functions: FunctionReq[];
  metrics: MetricReq[];
  interfaces: InterfaceReq[];
  structure: StructureReq;
  process: ProcessReq;
  cost: CostReq;
  environment?: EnvironmentReq;
  /** 所有推断项集中列出，便于审阅时逐个确认 */
  assumptions: string[];
  /** 未决问题：缺信息但不阻塞建模 */
  openQuestions: string[];
};

// ---------------------------------------------------------------------------
// 诊断
// ---------------------------------------------------------------------------

export type SpecDiagnostic = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  path: string;
  message: string;
  fixHint?: string;
};

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

const PRIORITIES: readonly Priority[] = ['must', 'should', 'nice'];

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验 Spec。返回空数组表示合法。
 * 这里的规则刻意严格：Spec 是整个系统的需求基线，宁可在入口拒绝，也不要把脏数据带进编译器。
 */
export function validateSpec(spec: unknown): SpecDiagnostic[] {
  const out: SpecDiagnostic[] = [];
  const push = (
    code: string,
    severity: SpecDiagnostic['severity'],
    path: string,
    message: string,
    fixHint?: string,
  ) => out.push({ code, severity, path, ...(fixHint ? { fixHint } : {}), message });

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    push('SPEC_NOT_OBJECT', 'error', '$', 'Spec 必须是对象');
    return out;
  }
  const s = spec as Partial<ProductSpec>;

  for (const key of ['version', 'id', 'name', 'summary'] as const) {
    if (typeof s[key] !== 'string' || !(s[key] as string).trim()) {
      push('SPEC_FIELD_MISSING', 'error', key, `${key} 必须是非空字符串`);
    }
  }

  // 功能块
  if (!Array.isArray(s.functions) || s.functions.length === 0) {
    push('SPEC_NO_FUNCTION', 'error', 'functions', '至少需要一个功能块', '哪怕只有"供电 + 指示"也要写清');
  } else {
    const seen = new Set<string>();
    s.functions.forEach((f, i) => {
      const p = `functions[${i}]`;
      if (!f || typeof f !== 'object') {
        push('SPEC_NOT_OBJECT', 'error', p, '功能块必须是对象');
        return;
      }
      if (!f.id) push('SPEC_FIELD_MISSING', 'error', `${p}.id`, '功能块缺少 id');
      else if (seen.has(f.id)) push('SPEC_DUPLICATE_ID', 'error', `${p}.id`, `功能块 id 重复：${f.id}`);
      else seen.add(f.id);
      if (!f.name) push('SPEC_FIELD_MISSING', 'error', `${p}.name`, '功能块缺少 name');
      if (!f.blockKind) push('SPEC_FIELD_MISSING', 'error', `${p}.blockKind`, '功能块缺少 blockKind');
      if (typeof f.required !== 'boolean') {
        push('SPEC_FIELD_MISSING', 'error', `${p}.required`, 'required 必须是布尔值');
      }
    });
  }

  // 指标：核心规则 —— 没有容差就无法判定
  if (!Array.isArray(s.metrics) || s.metrics.length === 0) {
    push('SPEC_NO_METRIC', 'warning', 'metrics', '没有登记任何可度量指标，后续无法做"指标复验"');
  } else {
    s.metrics.forEach((m, i) => {
      const p = `metrics[${i}]`;
      if (!m || typeof m !== 'object') {
        push('SPEC_NOT_OBJECT', 'error', p, '指标必须是对象');
        return;
      }
      if (!m.name) push('SPEC_FIELD_MISSING', 'error', `${p}.name`, '指标缺少 name');
      if (!isNum(m.value)) push('SPEC_FIELD_MISSING', 'error', `${p}.value`, '指标 value 必须是有限数');
      if (!m.unit) push('SPEC_FIELD_MISSING', 'error', `${p}.unit`, '指标缺少 unit');
      if (!PRIORITIES.includes(m.priority)) {
        push('SPEC_FIELD_MISSING', 'error', `${p}.priority`, `priority 必须是 ${PRIORITIES.join(' | ')}`);
      }
      const tol = m.tolerance;
      const hasTol =
        !!tol &&
        typeof tol === 'object' &&
        (isNum(tol.min) || isNum(tol.max) || isNum(tol.pct));
      if (!hasTol) {
        push(
          'SPEC_METRIC_INCOMPLETE',
          'error',
          `${p}.tolerance`,
          `指标 "${m.name}" 没有容差，无法判定达标与否`,
          '给 min / max / pct 之一，例如 ±10% 写 {pct:10}',
        );
      }
      if (m.assumed && !m.basis) {
        push(
          'SPEC_ASSUMPTION_NO_BASIS',
          'error',
          `${p}.basis`,
          `指标 "${m.name}" 标记为推断值但没有给依据`,
          '写 basis 说明推断来源（模板/数据手册/经验值）',
        );
      }
    });
  }

  // 结构 / 工艺 / 成本
  if (s.structure && typeof s.structure === 'object') {
    const bm = s.structure.boardMax;
    if (bm && (!isNum(bm.w) || !isNum(bm.h) || bm.w <= 0 || bm.h <= 0)) {
      push('SPEC_STRUCTURE_INVALID', 'error', 'structure.boardMax', 'boardMax 的 w/h 必须是正数');
    }
  }
  if (s.process && typeof s.process === 'object') {
    if (![2, 4, 6].includes(s.process.layers)) {
      push('SPEC_PROCESS_INVALID', 'error', 'process.layers', 'layers 只支持 2 / 4 / 6');
    }
    if (!isNum(s.process.thicknessMm) || s.process.thicknessMm <= 0) {
      push('SPEC_PROCESS_INVALID', 'error', 'process.thicknessMm', 'thicknessMm 必须是正数');
    }
  } else {
    push('SPEC_FIELD_MISSING', 'error', 'process', '缺少工艺约束（层数/板厚/铜厚/表面处理）');
  }
  if (s.cost && typeof s.cost === 'object') {
    if (!isNum(s.cost.targetCny) || s.cost.targetCny <= 0) {
      push('SPEC_COST_INVALID', 'error', 'cost.targetCny', '目标成本必须是正数');
    }
    if (!isNum(s.cost.quantity) || s.cost.quantity <= 0) {
      push('SPEC_COST_INVALID', 'error', 'cost.quantity', '数量必须是正整数');
    }
  } else {
    push('SPEC_FIELD_MISSING', 'error', 'cost', '缺少成本约束');
  }

  // 假设清单必须覆盖所有 assumed 指标
  if (Array.isArray(s.metrics)) {
    const assumedCount = s.metrics.filter((m) => m?.assumed).length;
    const listed = Array.isArray(s.assumptions) ? s.assumptions.length : 0;
    if (assumedCount > listed) {
      push(
        'SPEC_ASSUMPTION_UNLISTED',
        'warning',
        'assumptions',
        `有 ${assumedCount} 个推断指标，但 assumptions 只列了 ${listed} 条`,
      );
    }
  }

  return out;
}

/** 便捷判断：Spec 是否可用（无 error） */
export function isSpecUsable(spec: unknown): boolean {
  return validateSpec(spec).every((d) => d.severity !== 'error');
}
