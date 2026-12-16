# 状态转换与执行协议 · v1

范围为新建固定参考板。按[数据契约](DATA_CONTRACTS.md#state)实现纯状态函数。初态为 `running / PROJECT`，正常终态为 `done / DONE`，异常终态为 `blocked / 当前阶段`。本版没有自动回退写操作。需要补充规格时在进入初态前返回缺口。

## 如何阅读

先确认目标参数、测试目录和供应商配置，再检查规格及硬锁。参考入口只向 `createFlow` 传入已选定的[参考规格](DATA_CONTRACTS.md#spec)。`version=0`、`nextSeq=0`、`evidence={}`、`placed={}`、`nets=[]`，没有待办调用及旧文件。新参考流程的默认 `maxSteps=24`，显式设置必须为正安全整数，不采用旧循环的软预算延长机制。

每行要求**所有前序阶段均已确认**。除 PLACE 可重复四次，各个阶段均只执行一次。表中只列额外条件。除 `VERIFY` 外所有调用均走正式工具注册表。所有回执都先过序号、版本和 `result.ok===true` 检查。字段只在当前回执的 `data` 中读取，PROJECT 另核对写后的会话。每行右栏是唯一合法的成功后继。

<a id="transitions"></a>
## P7 可选电源指示灯

以下迁移表及版本示例描述基础四件板。自动选型的带灯分支在 output 后依次放置 limit（R3）和 led（D1），共 6 件、5 个不同料号。SEARCH 与 FOOTPRINT 必须覆盖这 5 个料号，SCH_REVIEW、SYNC、LAYOUT、FAB 的器件数均为 6。完成第 6 次 PLACE 才进入 WIRE。共 17 次工具调用和一次本地复核，终态版本 12。

在四个基础网络上增加 VBUS_5V 到 R3.1、GND 到 D1 负极，另建 LED_A 连接 R3.2 与 D1 正极。极性按实际符号的 + 和 - 引脚读取。5 网共 16 个电气端点，仍需核对声明、原理图和 PCB 焊盘。缺少极性或限流证据时停止。

## 成功迁移表

| 阶段 | 唯一动作与附加前提 | 必需的实际证据 | 后继 |
|---|---|---|---|
| PROJECT | `eda_project`，`fresh=true`，未绑定工程 | `isolated=true`、`reused=false`，回执中的工程和会话 ID 与保存的 `Project` 一致，图页和原理图 UUID 非空 | SEARCH |
| SEARCH | `eda_search`，一次查询[三个精确料号](ENGINEERING_RULES.md#e2) | `devices[].lcsc` 覆盖全部指定料号。仅有 `localDevices`、非零计数或提示文字不足以证明官方库可放置 | FOOTPRINT |
| FOOTPRINT | `eda_check_footprint`，`lcscs` 为去重后的三项 | `checked=3`，`usable` 集合完全相等，`blocked` 和 `errors` 均为空数组 | PLACE |
| PLACE | `eda_place`，一次一个，取 `usb → cc1 → cc2 → output` 首个未放角色 | 料号匹配，返回真实组件 ID、位号、器件名和非空引脚列表，符合 [E2](ENGINEERING_RULES.md#e2)。以角色累积，不覆盖前件 | 不足四件仍为 PLACE，齐全后 WIRE |
| WIRE | `eda_wiring`，先按 [E3](ENGINEERING_RULES.md#e3) 检查全部端点 | `wiringVerified=true`，`issues` 为空数组，`unresolved`、`singlePinNets` 均缺省或空数组。保存本次已验证输入中的完整 `nets` | SCH_REVIEW |
| SCH_REVIEW | `eda_review`，`scope=sch` | 同 scope，`schematic.components=4`、`schematic.erc.errors=0`，`schematic.singlePinNets` 空，满足下文审查条件 | SYNC |
| SYNC | `eda_pcb_sync`，`resetTraces=true` 仅限本次独立空板首次同步 | `netSource=official`、`pcbUuid` 非空、`after=4`，`designators` 与四件实际位号完全一致。记录 PCB 身份 | OUTLINE |
| OUTLINE | `eda_pcb_outline`，参考尺寸 | `layer11Count` 为正整数，实际 `width/height` 均为有限正数。保留自动扩框记录 | LAYOUT |
| LAYOUT | `eda_pcb_layout`，`engine=cluster`、`gap=120` | `engine=cluster`、`components=4`、`placed[].des` 与实际四个位号集合相等，坐标有限。零位移本身不能证明失败 | ROUTE |
| ROUTE | `eda_pcb_route`，`engine=official`、`rulesPreset=fine`、`skipNets=[]` | `engine=official`、`jobState=completed` 且 `routingState(data)=complete`。未知值及未布通均阻塞 | PCB_REVIEW |
| PCB_REVIEW | `eda_review`，`scope=pcb` | 同 scope，`pcb.hasOutline=true`、`pcb.drc.source=official`、`pcb.drc.errors=0`，满足审查条件 | FAB |
| FAB | `eda_fab`，仅 `{}`，使用默认三类文件和目录 | [E4](ENGINEERING_RULES.md#e4) 成立，`pcbContent.components=4`、`hasOutline=true`，保存当前 `bundle` | VERIFY |
| VERIFY | `local_verify`，仅 `{}`，调用内部只读 `verify` | 本轮目录内三份真实文件通过[文件复核](ACCEPTANCE.md#files)，返回三个 `VerifiedFile`，与 `bundle` 逐一匹配，保存 `files` | DONE |
| DONE | 无 | `status=done`，无 `pending` 及 `fault`，两个交付标记同属当前版本 | 禁止继续调用 |

两次审查都要求 `mustFix` 和 `blocked` 为空数组，`verdict` 为 `pass` 或仅含提示的 `warn`。不能接受因缺失证据或必要检查被跳过而产生的警告。`scope=all` 不替代两个独立阶段。`eda_review` 不能替代 `eda_fab` 内的实时核验。

<a id="execute"></a>
## 单步协议

除 `PLACE` 外不得传 `action.role`。`action.input` 精确等于表中指定字段，未列出的字段一律拒绝。`OUTLINE` 传 `width` 与 `height`，`SEARCH` 只传 `keyword`，`FOOTPRINT` 只传 `lcscs`，`WIRE` 只传完整的 `nets` 与宿主设置的 `powerSymbols`。不得添加输出目录、工程选择、强制参数或任意 CLI 片段。

1. 检查状态、预算、前置证据及工程身份。只有 `running` 允许发出动作。有 `pending` 时先停止，禁止发出第二个动作。
2. `nextAction` 只构造当前动作。仅 WIRE 请求提案。`checkAction` 对动作名称、角色、输入键和值做白名单匹配。`begin` 也检查阶段与动作名、所需前证和预算，不能通过直接调用绕过。阶段到工具名的对应表只维护一份。
3. `begin` 返回新状态，按下表失效、登记 `pending` 并消耗一个步数。`attachFlow` 合并后调用 `session.save()`。保存失败时不调用工具。
4. 对外部动作调用一次 `call(name,input,session.context())`。内部复核只读本地文件。使用登记的输入副本，执行过程中不得被模型改写。计时并构造 `Step`，`index=pending.seq`。
5. `settle` 校验回执，成功时写相应证据，清除 `pending`，推进状态。失败时 `block` 保留最后的登记和错误。把新状态合并到**工具执行后最新的** `session.state.design` 并落盘，避免覆盖工具刚写入的 `eda`。
6. `record` 记录本次步骤，确认保存和记录成功后才开始下一步。拒绝提案没有下发工具，错误写入运行结果和 `run.end`，不伪造一次成功动作。最后一个步骤可恰好耗尽预算并成功结束。

理想离线轨迹有 15 次注册表调用和 1 次本地文件复核，共 16 步。步骤序号为 0 到 15。连线提案请求、日志和状态保存不计入工具步数。模型请求单独限额。

<a id="invalidate"></a>
## 版本与失效

`begin` 在可能写入设计的动作之前将 `version` 加一。每次放置都加一。即使外部操作失败也不能恢复旧版本。每次写入清空受影响阶段及其下游的证据，清理相关事实、`bundle` 和 `files`。不删除磁盘上的用户文件。

| 变化 | 最早失效点 | 保留与清理 |
|---|---|---|
| 新建工程 PROJECT | PROJECT | 初始化空事实，禁止自动改绑旧工程 |
| 放置 PLACE | PLACE | 保留本轮已确认角色，清空旧网表及 PCB 身份 |
| 改线 WIRE | WIRE | 保留器件，清空旧网表及 PCB 身份 |
| 同步 SYNC | SYNC | 保留原理图验证，重取 PCB 身份 |
| 画框 OUTLINE、布局 LAYOUT、布线 ROUTE | 各自动作所在阶段 | 保留上游和 PCB 身份，清除本阶段及以后标记 |
| 导出 FAB | FAB | 不加设计版本，清除旧包及旧文件复核，导出失败也不能沿用 |
| 搜索、封装体检、两次审查、文件复核 | 无设计写入 | 不加版本，失败仍阻塞 |
| 外部编辑、调换工程、换料或改需求 | 不能可靠判定时全部失效 | v1 停止并交回核对。局部重算留给 P5、P7 |

正常轨迹在 PROJECT 后版本为 1，四个 PLACE 后为 5，WIRE 后为 6，SYNC、OUTLINE、LAYOUT、ROUTE 后依次为 7、8、9、10。FAB 和 VERIFY 均为 10。证据版本记录产生时刻，早期上游证据不会为了匹配新版本而改写。

<a id="failure"></a>
## 停止与恢复顺序

| 条件 | 要执行的动作 |
|---|---|
| 未知 schema、损坏或跨任务状态 | 拒绝加载，不覆盖原文件 |
| 已结束状态收到重复调用 | 不写入、不重复导出。已结束批次须独立复核文件后才能计数 |
| 未完成登记、异常退出或调用超时 | 停在当前阶段，保留登记。v1 禁止自动重放，即使工具声明 `idempotent=true` |
| 预算用尽、原生一次返回多个提案、参数不符 | 未执行动作不下发，按[模型策略](MODEL_POLICY.md)处理可纠正的提案。预算检查在模型请求之前 |
| 回执序号或版本错，工程 UUID 变化 | 保存阻塞原因，不接收旧回执，不尝试清空或切换其他工程 |
| 调用失败或证据缺失 | 当前步骤只能记录失败或未达标。保留工具的原始 `ok` 和失败原因，运行结果 `ok=false` |
| 写后保存或记录失败 | 立即停止，尽力标记阻塞，不返回成功。即使快照已为 DONE，缺少有效 `run.end` 也不能续验计数 |

`--resume-root` 只复核同批已完整结束的轮次，见[批次验收](ACCEPTANCE.md#live)。旧入口的 `--resume` 不会恢复这里的外部操作。
