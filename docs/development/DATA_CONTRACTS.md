# 数据契约 · v1

本文件冻结字段名、单位、纯函数边界与错误出口。以下 TypeScript 描述目标接口，声明中的 `declare` 只用于说明签名。类型名与源文件的对应关系见[架构](ARCHITECTURE.md)。生产代码应引用仓库中的公共类型。

<a id="compat"></a>
## 1　沿用现有接口

[公共类型](../../src/agent/types.ts)中的 `JsonSchema`、`ToolResult`、`Step`、`RunResult`、`SessionHandle`、`Lock` 和 `LlmProvider` 保持兼容。`ToolRegistry` 来自 [session.ts](../../src/agent/session.ts)，`PinNet` 来自 [schematic-netlist.ts](../../src/lceda/schematic-netlist.ts)。`ProgressStep` 来自 [progress.ts](../../src/agent/progress.ts)。生产实现不从 `scripts/` 或 `tests/` 导入。

| 边界 | 模型及工具能返回什么 | 程序需要校验什么 |
|---|---|---|
| 工具调用 | `ToolResult<unknown>` | 先判断 `ok`。失败读取 `error.code/message/fixHint`，成功按当前阶段校验 `data` 的实际形状。字段缺失不能用默认成功值 |
| 步骤 | `Step` 的 `index/tool/input/result/ms/at` | index 从 0 递增，ms 为非负毫秒，at 为 ISO 时间。拒绝执行也要留下原因 |
| 进度 | `{tool,ok,data?}` | `data` 只取成功分支，进度文字不能授权迁移 |
| 运行结果 | `RunResult` 的 `ok/steps/summary/failedAt?` | 参考路径只有 `DONE` 返回 `ok:true`。失败用阶段名作 `failedAt`，摘要写错误码、缺失证据和已完成阶段 |
| 工具日志 | `TranscriptStore.start/step/end` | `step.result` 是回调载荷，[日志代码](../../src/agent/transcript.ts)会截断大结果。`__truncated` 不可作为完整证据 |

<a id="p0"></a>
## 2　P0 共用函数

```ts
// src/agent/workflow-checks.ts
type Routing = 'complete' | 'incomplete' | 'unknown'
declare function routingState(data: unknown): Routing

// src/agent/delivery.ts
type FabKind = 'gerber' | 'bom' | 'pickplace'
type FabFileRef = { kind: FabKind, path: string, bytes: number }
type FabBundle = { gate: { ok: true }, files: FabFileRef[] }
declare function currentFab(steps: readonly ProgressStep[]): FabBundle | null
```

- `routingState` 针对成功路由结果。`ratlinesAfter` 是非负安全整数且大于 0 时返回 `incomplete`，优先于矛盾的 `complete:true`。为 0 且 `complete===true` 才是 `complete`。为 0 但 `complete===false` 仍为 `incomplete`。其余情况为 `unknown`，包括缺失、字符串和负数。失败回执不进入成功分支。
- `currentFab` 只认证本次步骤链中的制造包元数据，按 [E4](ENGINEERING_RULES.md#e4) 判定。三个必需种类各一份，路径非空且互异，字节数为正安全整数。允许额外的 `netlist`，返回时只保留必需项。`gate.ok===true`，`unverified` 只能缺省或为 `false`。校验文件内容是 P1-07 的独立步骤。
- `validateInput(schema,input): string[]` 的签名保持不变。支持现有 JSON Schema 子集，逐层验证对象、数组 `items`、类型及枚举。仅在 `additionalProperties:false` 时禁止多余字段。对象的必填字段必须为自身属性。数字必须有限。报告路径如 `nets[1].pins[0]`，注册表仍返回 `INVALID_INPUT`。

<a id="spec"></a>
## 3　需求和实物

```ts
type Role = 'usb' | 'cc1' | 'cc2' | 'output' | 'limit' | 'led'
type Source = 'user' | 'rule' | 'assumption' | 'unknown'
type Fact<T> = { value: T, source: Exclude<Source, 'unknown'> } |
               { value: null, source: 'unknown' }
type SpecV1 = {
  version: 1
  task: 'usb_c_power_sink'
  voltageMv: Fact<number>
  currentMa: Fact<number>
  dataTransfer: Fact<boolean>
  powerDelivery: Fact<boolean>
  output: Fact<'header_2p'>
  indicator?: { value: true, source: 'user' }
  lockedParts: Partial<Record<Role, string>>
  preferences: ('compact' | 'hand_soldering')[]
}
type Placement = {
  role: Role
  lcsc: string
  deviceName: string
  componentId: string
  designator: string
  pins: { number: string, name: string }[]
}
type Project = { projectId: string, sessionId: string, schematicUuid: string, pageUuid: string }
type VerifiedFile = FabFileRef & { sha256: string }
```

P7 仅当原文明确要求电源指示灯且草案提交 `indicator: true` 时增加 `limit` 和 `led`。无灯任务省略该字段，拒绝额外角色。颜色与限流规格由配方确定，模型不得锁定料号。

额定电压用 mV，设计电流用 mA，均为正安全整数。原理图坐标沿用编辑器单位，板框尺寸和布局间距用 mil。`lockedParts` 的值必须是精确大写 C 码，执行程序依据明确的用户锁定或已选参考任务填写，不能由模型擅自添加或替换。需求来源由宿主核定，模型只提交草案。`null` 与数字 0、布尔 `false` 含义不同。

**已选参考规格的唯一实例**。没有声明负载电流，限定为已有参考板的软件验收，不能据此声称满足任意负载。未来自由需求中缺少决定器件或工艺的参数须进入待确认，不能照抄参考值。

```json
{
  "version": 1,
  "task": "usb_c_power_sink",
  "voltageMv": { "value": 5000, "source": "rule" },
  "currentMa": { "value": null, "source": "unknown" },
  "dataTransfer": { "value": false, "source": "rule" },
  "powerDelivery": { "value": false, "source": "rule" },
  "output": { "value": "header_2p", "source": "rule" },
  "lockedParts": { "usb": "C456012", "cc1": "C269716", "cc2": "C269716", "output": "C124375" },
  "preferences": []
}
```

两个同料号电阻的 `componentId` 必须不同。`number` 用字符串，保留 `A12` 等标识。`PinNet` 中每个端点为实际的 `designator.number`。用户锁仍读 `SessionState.locks`，任何冲突在建立工程前阻止。保留 `spec/specFrozen` 及其他已有字段，无迁移时不得覆盖。

<a id="state"></a>
## 4　工作流快照

```ts
type Stage = 'PROJECT' | 'SEARCH' | 'FOOTPRINT' | 'PLACE' | 'WIRE' |
  'SCH_REVIEW' | 'SYNC' | 'OUTLINE' | 'LAYOUT' | 'ROUTE' |
  'PCB_REVIEW' | 'FAB' | 'VERIFY' | 'DONE'
type ActiveStage = Exclude<Stage, 'DONE'>
type Stamp = { seq: number, version: number }
type Action = {
  stage: ActiveStage
  tool: string
  input: Record<string, unknown>
  role?: Role
}
type Pending = Stamp & { action: Action }
type Fault = { code: string, message: string }
type FlowState = {
  schema: 1
  taskId: string
  modelId: string
  spec: SpecV1
  status: 'running' | 'blocked' | 'done'
  stage: Stage
  version: number
  nextSeq: number
  maxSteps: number
  project?: Project
  pcbUuid?: string
  placed: Partial<Record<Role, Placement>>
  nets: PinNet[]
  evidence: Partial<Record<ActiveStage, Stamp>>
  pending?: Pending
  fault?: Fault
  bundle?: FabBundle
  files?: VerifiedFile[]
}
type Receipt = Stamp & { result: ToolResult, project?: Project }
type Check<T> = { ok: true, value: T } | { ok: false, error: Fault }
```

- `schema` 是快照格式，`spec.version` 是需求格式，`version` 是当前运行的设计版本。均与旧的 `SessionState.revisions` 分开。`taskId` 每轮新建，`modelId` 是模型配置标识，规则模式的标识留给 M3。
- `nextSeq` 从 0 开始。`begin` 将当时的 `nextSeq` 写入 `pending.seq`，再递增一次。设计写操作先更新版本，再写 `pending.version`。`Receipt` 的序号与版本由调度器从发出调用时冻结的登记项复制，不从模型或工具正文读取。
- `evidence` 只保存已完成阶段的确认标记。`PLACE` 放完当前规格要求的全部器件才盖章。先前版本的上游确认仅在依赖未被修改时保留，失效规则见[迁移表](WORKFLOW.md#invalidate)。交付要求 `FAB` 和 `VERIFY` 均对应当前版本。
- `PROJECT` 成功时，从 `session.state.design.eda` 取 `Project` 并与工具回执交叉核对。其他工具不接受返回值自行替换工程身份。`pcbUuid` 来自 `SYNC`。`bundle` 保存当前导出元数据，`files` 只在本地复核后存在。原始路径只保留在本机。
- 快照放在 `session.state.design.workflow`，与 `design.eda` 并列，更新时保留所有原有字段。旧会话没有该键时视作无工作流，未知版本或畸形数据报告 `WORKFLOW_STATE_INVALID`，不自动覆盖。`design.eda.lastRun` 和 transcript 摘要只作说明。

<a id="api"></a>
## 5　模块边界

```ts
// workflow-state.ts
type Start = { taskId: string, modelId: string, spec: SpecV1, maxSteps: number }
declare function createFlow(start: Start): Check<FlowState>
declare function readFlow(design: unknown): Check<FlowState | null>
declare function attachFlow(design: unknown, state: FlowState): Record<string, unknown>
declare function begin(state: FlowState, action: Action): Check<FlowState>
declare function settle(state: FlowState, receipt: Receipt): Check<FlowState>
declare function block(state: FlowState, error: Fault): FlowState

// design/recipes/usb-c-power.ts
declare function referenceSpec(): SpecV1
declare function nextAction(state: FlowState, proposal?: unknown): Check<Action>
declare function checkAction(state: FlowState, action: Action): Check<true>

// agent/workflow.ts
type Dependencies = {
  session: SessionHandle
  call: (name: string, input: unknown, ctx: ToolContext) => Promise<ToolResult>
  propose: (placed: Placement[]) => Promise<unknown>
  verify: (dir: string, bundle: FabBundle) => Promise<Check<VerifiedFile[]>>
  record: (step: Step) => void
}
declare function runWorkflow(state: FlowState, deps: Dependencies): Promise<RunResult>

// agents/typec-reference.ts
type ReferenceOptions = {
  dir: string
  provider: LlmProvider
  modelId: string
  maxSteps?: number
}
declare function runTypecReference(opts: ReferenceOptions): Promise<RunResult>
```

`ToolContext` 同样来自公共类型。`call` 在正式路径绑定 `createRegistry().call` 的实例，测试传记录调用的替身。`propose` 只返回 `{nets: PinNet[]}`。`verify` 只读文件，成功转换为内部 `ToolResult`，`data={files}`。`VERIFY` 的保留动作名为 `local_verify`，不注册为外部工具。`record` 将 `Step` 按现有格式记入 transcript，失败记录 `error`，成功记录 `data`。

`Check` 的失败分支不修改传入状态。控制器调用 `block` 生成阻塞状态，保留可疑写入的 `pending`。若回执不属于当前动作，不消耗或替换原有登记。只有 `settle` 接受并完成的动作才能清空 `pending`。不把 `Check` 直接当 `ToolResult` 返回给调用者。

对外标识固定为 `typec-reference/v1`。参考运行用 `TranscriptStore.start("typec-reference/v1", modelId, dir)`，`taskId` 每轮不同。命令的参数或配置错误退出 2，已开始的工作流未交付退出 1，仅验证完成退出 0。

<a id="errors"></a>
## 6　错误出口

| 代码 | 判定与下一步 |
|---|---|
| `INVALID_INPUT` | 参数或规格不符，执行前拒绝 |
| `WORKFLOW_STATE_INVALID` | 状态损坏、未知格式或阶段缺少必要证据，保留原文件 |
| `WORKFLOW_ACTION_DENIED` | 工具、角色、参数或阶段不被允许，不下发 |
| `WORKFLOW_RECEIPT_MISMATCH` | 序号或版本不匹配，保留登记并阻塞 |
| `WORKFLOW_EVIDENCE_MISSING` | 调用成功但回执不合格，报告缺哪个字段或条件 |
| `WORKFLOW_RECONCILE_REQUIRED` | 存在未结操作或结果未知，读回核对前不再写 |
| `WORKFLOW_BUDGET_EXCEEDED` | 步数或提案次数耗尽，保存后停止 |
| `WORKFLOW_PROVIDER_FAILED` | 模型请求异常，保留脱敏原因，不切换服务 |
| `WORKFLOW_IO_FAILED` | 保存、记录或外部操作异常，停止并报告最后持久状态 |
| `DESIGN_REQUIREMENT_UNMET` | 锁冲突或拓扑不合规，不放宽约束 |
| `EDA_PROJECT_MISMATCH` | 目标身份缺失或不符，停止所有项目写入 |
| `FAB_GATE_BLOCKED` | 制造验证失败，保留原始原因，不强制导出 |
| `FAB_FILES_INVALID` | 文件缺失、路径越界、大小或摘要不符，撤销交付结论 |

已有工具明确返回失败时优先保留原始错误码和脱敏信息。结构错误、证据不足和外部调用异常分开报告。
