/**
 * 错误修法手册：把「已知错误码」映射到「下一步该做什么」。
 *
 * **为什么需要**：Agent 拿到 `ok:false` 后只有 error.code + message + fixHint。
 * fixHint 是工具作者写的、偏具体的提示；但同一个错误码在不同上下文里
 * 需要的动作不同（比如 NEW_PART_NOT_FOUND：本地库有 vs 两边都没有，出路完全不同）。
 *
 * 更重要的是**有些错误根本不该重试**（LOCK_VIOLATION、SPEC_INVALID），
 * 而没有 playbook 时 Agent 常见的反应是「再试一次同样的调用」——
 * 实测会连续 3 次失败然后中止，白烧几步。
 *
 * 这里给每个码标注：
 *  · retryable：原样重试有没有意义（false 就别浪费步数）
 *  · wrongMove：常见错误反应，明确告诉它不要这么做
 *  · steps：该按什么顺序做
 *
 * 用法：loop 在把错误回填给模型时，自动把 playbook 附在 error 后面，
 * 模型不需要额外调用工具就能看到修法。
 */

export type Playbook = {
  /** 原样重试是否有意义 */
  retryable: boolean;
  /** 常见错误反应，明确禁止 */
  wrongMove?: string;
  /** 该怎么做（按顺序） */
  steps: string[];
};

const PLAYBOOKS: Record<string, Playbook> = {
  // ---- 上下文 / 前置条件 ----
  NO_CONTEXT: {
    retryable: false,
    wrongMove: '不要重试同一个工具——上下文缺失不会自己好',
    steps: ['先调 eda_project（A 路径）或 wish_init（B 路径）建立上下文', '再重试原操作'],
  },
  NOTHING_PLACED: {
    retryable: false,
    steps: ['先 eda_place 放器件', '再 eda_wiring 连线'],
  },
  NO_PCB: {
    retryable: false,
    steps: ['先 eda_pcb_sync 把原理图同步到 PCB', '再操作 PCB 相关工具'],
  },

  // ---- 器件选取 ----
  NEW_PART_NOT_FOUND: {
    retryable: false,
    wrongMove: '**不要换成它能查到的别的料然后声称完成**——那等于没改',
    steps: [
      '看 fixHint 区分：本地库有（走 wish build）还是两边都没有',
      '两边都没有 → eda_search 搜**规格**（如 "MLCC 100nF 0402"）找到真实 C 码',
      '拿到真实 C 码再 eda_replace；仍然失败就如实告知用户',
    ],
  },
  COMPONENT_NOT_FOUND: {
    retryable: false,
    steps: ['eda_inspect({full:true}) 看真实位号列表', '用列表里存在的位号重试'],
  },
  INVALID_LCSC: {
    retryable: false,
    steps: ['C 码必须形如 C1234（C + 数字）', '不确定就先 eda_search'],
  },
  DEVICE_NO_PINS: {
    retryable: false,
    wrongMove: '不要继续用这个器件——它没有引脚定义，连不上任何东西',
    steps: ['换一个同规格的其他器件（eda_search 找得到就有符号）'],
  },
  DEVICE_NOT_IN_LIBRARY: {
    retryable: false,
    steps: ['先用 wish_gen_parts 或 B 路径构建这个器件的三件套', '再回到 A 路径放'],
  },
  DUPLICATE_DESIGNATOR: {
    retryable: false,
    wrongMove: '不要换一个位号硬塞——要换器件用 eda_replace',
    steps: ['要换料 → eda_replace({designator, newLcsc})', '要新增 → 用 eda_inspect 里没被占用的位号'],
  },
  SELECT_FAILED: {
    retryable: true,
    steps: ['看 fixHint 里的过滤原因（库存/停产/参数）', '放宽一个约束再选', '仍然为空就如实报缺口，不要硬凑'],
  },

  // ---- 连线（最容易自毁的地方）----
  WIRING_WOULD_BREAK_NET: {
    retryable: true,
    wrongMove: '**不要硬压着只连一个引脚**——那会拆掉该网络已有的全部连接',
    steps: [
      '如果你只是想换器件：用 eda_replace（它自动按引脚号接回原网络），不要手动 eda_wiring',
      '确实要改拓扑：把该网络的**所有**该相连引脚都列进 pins',
      '不确定该连谁：eda_inspect({full:true}) 先看现有网络',
    ],
  },
  WIRING_PIN_UNRESOLVED: {
    retryable: true,
    wrongMove: '**不要原样重试**——位号写错了，同样的参数再调一次结果不会变',
    steps: [
      '看 error.fixHint 里给出的「板上现有的位号」，以它为准改网表里的 pins',
      '位号以 eda_place 返回的 designator 为准：不同种类器件的前缀不同（稳压器可能是 K，IC 可能是 U）',
      '不确定板上有什么就调 eda_inspect 看，不要凭记忆写位号',
    ],
  },
  EDA_PROJECT_FAILED: {
    retryable: false,
    wrongMove: '**不要反复重试 eda_project**——如果消息里写着「未登录」，重试多少次都一样',
    steps: [
      '消息含「未登录」→ 这是环境问题：停下来告诉用户「请在嘉立创EDA窗口里重新登录」，然后结束本轮',
      '消息含 createFailed 且不是登录问题 → 可能是工程重名，换一个 boardName 再试一次',
      '其它情况 → 用 eda_pcb_status 或重新打开编辑器窗口确认状态，不要连续调用',
    ],
  },
  FAB_GATE_BLOCKED: {
    retryable: true,
    wrongMove: '**不要传 force 绕过闸门**——被拦下说明这块板不能制造，强行导出的文件是废板',
    steps: [
      '看 data.gate.issues 里的分类：DRC_FAILED 按 issues 里的类型逐类修，RATLINES 说明还有线没布通',
      'No Connection 多 → 多数是网络没同步全：eda_pcb_sync 后看返回的 netSource 是否为 official',
      'Netlist Error → 原理图和 PCB 网表不一致：检查 eda_wiring 是否漏了连接器的脚（看 floatingPins）',
      'Safe Spacing → 密引脚板先 eda_pcb_rules({action:"set",preset:"fine"}) 再重布',
      'DRC_UNAVAILABLE → PCB 没激活，先 eda_pcb_status，不要反复调 eda_fab',
      '修完重新 eda_fab（不带 force）',
    ],
  },
  DUPLICATE_CALL_BLOCKED: {
    retryable: false,
    wrongMove: '**不要再用同样的参数调一次**——正是因为你这么做了，系统才拦下这次调用',
    steps: [
      '先 eda_inspect({full:true}) 看真实状态：板上现在有什么、网络连到哪',
      '按上一次失败返回的 fixHint 改参数（补全引脚、换工具、换坐标）',
      '如果确实改了参数，正常调用；如果实在不知道该怎么改，就如实报告卡在哪一步，不要空转',
    ],
  },
  WIRING_NO_SEGMENTS: {
    retryable: true,
    steps: ['检查 pins 里的位号/引脚号是否真实（用 eda_place 返回的）', '单引脚网络不会画出线段，至少 2 个引脚'],
  },
  SCH_SINGLE_PIN_NET: {
    retryable: true,
    steps: [
      '信号网络必须至少两端相连；单引脚说明漏连了',
      '真的不用这个脚 → 命名成 NC（NC_xxx），ERC 会放行',
      '接固定电平（CE/EN）→ 并进 VCC/GND 网络，不要单独建网',
    ],
  },

  // ---- PCB ----
  PCB_NO_OUTLINE: {
    retryable: false,
    wrongMove: '不要反复重试布线——没有板框时 Gerber 缺外形层、引擎也会拒绝',
    steps: ['先 eda_pcb_outline({width, height}) 画板框', '再 eda_pcb_route / eda_pcb_pour'],
  },
  PCB_SYNC_FAILED: {
    retryable: true,
    steps: ['确认原理图和 PCB 在同一个 Board 下（eda_pcb_status 看）', '原理图先通过 eda_review({scope:"sch"})'],
  },

  // ---- 锁定 / 规格（不该重试）----
  LOCK_VIOLATION: {
    retryable: false,
    wrongMove: '**不要试图绕过锁定**——那是用户已确认的约束',
    steps: ['把冲突如实报告给用户，让他决定是否解锁'],
  },
  SPEC_INVALID: {
    retryable: true,
    steps: ['看诊断里指出的字段', '补齐或改正后重新解析需求'],
  },
  SPEC_REQUIRED: {
    retryable: false,
    steps: ['先 wish_ask 或 wish_build 把需求解析成 Spec', '再执行后续步骤'],
  },
  PLAN_EMPTY:
    {
      retryable: false,
      steps: ['看 fixHint 里的缺口原因', '放宽器件约束或减少功能块', '仍然为空就如实报给用户'],
    },
  PLAN_NOT_FOUND: {
    retryable: false,
    steps: ['先完成选型（wish_build 第 2 步）再生成原理图'],
  },

  // ---- 通用失败（无特定知识）----
  EDA_SEARCH_FAILED: {
    retryable: true,
    steps: ['换更通用的关键词（类型 + 参数，如 "LDO 3.3V"）', '连续两次失败就别再搜，如实说明'],
  },
  INVALID_KEYWORD: {
    retryable: false,
    steps: ['关键词不能为空；给类型 + 参数 + 封装'],
  },
  TOOL_THREW: {
    retryable: true,
    wrongMove: '不要用完全相同的参数重试',
    steps: ['看 message 里的异常原因', '改参数或换工具', '连续 2 次同样异常就停下来报告'],
  },

  // ---- CLI 层（所有 EDA 操作的地基）----
  CLI_TIMEOUT: {
    retryable: true,
    wrongMove: '不要连续重试同一个长时间操作——编辑器卡住了重试也一样卡',
    steps: [
      'CLI 已经自动重试过 1 次，还失败说明是真的卡住了',
      '先 eda_diagnostics 看编辑器状态，或者 eda_project({fresh:false}) 重新握手',
      '文档可能没就绪：等一下再单独调一次原操作',
      '连续 2 次超时就停下来如实报告，不要耗光步数',
    ],
  },
  CLI_NO_BINARY: {
    retryable: false,
    steps: [
      '找不到嘉立创EDA CLI 可执行文件',
      '确认编辑器已安装并至少启动过一次，或用环境变量 LCEDA_CLI 指定路径',
      '这个错误重试没用，直接告诉用户',
    ],
  },
};

/** 查询某个错误码的修法；没有专门条目时返回 null */
export function playbookFor(code: string): Playbook | null {
  return PLAYBOOKS[code] ?? null;
}

/**
 * 把修法渲染成给模型看的短文本。
 *
 * 刻意保持精简（每条 1~2 行）：错误信息本身已经占了不少上下文，
 * 修法要能一眼扫完，不能变成又一篇长文档。
 */
export function renderPlaybook(code: string): string {
  const pb = playbookFor(code);
  if (!pb) return '';
  const parts: string[] = [];
  if (!pb.retryable) parts.push('原样重试没有意义');
  if (pb.wrongMove) parts.push(`禁止：${pb.wrongMove}`);
  if (pb.steps.length) parts.push(pb.steps.map((s, i) => `${i + 1}) ${s}`).join(' '));
  return parts.join('；');
}

/** 所有有修法的错误码（供测试与文档用） */
export function knownErrorCodes(): string[] {
  return Object.keys(PLAYBOOKS).sort();
}