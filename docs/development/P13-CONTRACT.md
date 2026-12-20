# P13 新路径契约 v1（设计稿）

按[执行队列](P13-NEXT.md)逐段落实。本页中的类型和命令是待实现接口，旧命令继续按原契约运行。新类型按卡片归属放置，避免先做一整套架构。示例只使用虚构数据。

<a id="fact"></a>
## A · 事实、问题和放行

沿用 [Fact 和 Source](../../src/agent/workflow-state.ts)，不扩大 Type-C 专属的 SpecV1。运行时输入一律从 unknown 解析，拒绝额外字段、异常枚举、非有限数、重复键值标识、空型号和越界数值。对外返回可序列化对象，禁止让模型直接给出 approved、分数或阶段。以下类型为各模块合并后的最小字段。

```ts
type EvidenceKind = 'user'|'manufacturer'|'library'|'derived'|'assumption'
type Datum<T> = { fact: Fact<T>, evidenceIds: string[] }
type Issue = {
  code: string, path: string, level: 'block'|'warn',
  remedy: 'user'|'research'|'proposal'|'operator',
  message: string, evidenceIds: string[]
}
type Gate<T> =
  | {ok:true, value:T, warnings:Issue[]}
  | {ok:false, issues:Issue[]}
```

- fact.source 为 unknown 时值必须为 null、证据为空。已知值至少关联一条本任务可解析证据。user 对应用户原文片段或明确选择，assumption 对应假设，rule 对应已核验厂商、官方库或可复算的派生证据。用户声明“采用 3.3 V”只能确定供电目标，不能证明芯片能承受它。
- 关键未知量、仅有假设、条件不适用、引用丢失、冲突均不放行。已明确为本次试验边界的负载等条件可以作为 user 输入，但报告仍须区分设计条件和测量值。禁止用置信度替代来源。问题按 code、path、evidenceIds 稳定排序并去重，保留所有阻断。失败分支不带可执行 value。
- 最小错误集包括 INPUT_INVALID、NEED_INPUT、UNSUPPORTED、SOURCE_UNVERIFIED、SOURCE_CONFLICT、PART_MISMATCH、PIN_MISMATCH、ELECTRICAL、BUDGET_EXHAUSTED、STALE、IDENTITY_MISMATCH、WRITE_UNCERTAIN、REPLAY_MISMATCH、CLEANUP_PENDING。沿用旧错误时保留原码与阶段。字段路径采用 `/devices/0/pins/3` 形式。修复职责按具体问题决定，只有 proposal 能触发改稿。

示例 A 区分了明确选择、未知值和需要澄清的问题。布尔值 false 和数值 0 都要按字段类型判断。

```json
{
  "knownFalse": {"fact":{"source":"user","value":false},"evidenceIds":["goal-1"]},
  "unknown": {"fact":{"source":"unknown","value":null},"evidenceIds":[]},
  "blocked": {"ok":false,"issues":[{"code":"NEED_INPUT","path":"/options/position","level":"block","remedy":"user","message":"本节点在总线末端还是中间？","evidenceIds":[]}]}
}
```

<a id="request"></a>
## B · 输入、锁定和改动传播

```ts
type UserEvidence = {
  id:string, taskId:string, revision:number, path:string, value:string|number|boolean,
  origin:{kind:'span', start:number, end:number, quote:string} | {kind:'confirmation'}
}
type RequestV1 = {
  version:1, taskId:string, revision:number, goal:string,
  kind:'i2c'|'can', target:Datum<string>, manufacturer:Datum<string>, package:Datum<string>,
  boardMv:Datum<number>, logicMv:Datum<number>, bitRate:Datum<number>,
  ports:{id:string, pins:Datum<string[]>}[],
  locks:{path:string, value:string|number|boolean, evidenceId:string}[],
  options: I2cOptions | CanOptions
}
type I2cOptions = {
  kind:'i2c', capPf:Datum<number>, riseNs:Datum<number>, sinkMa:Datum<number>,
  lowMv:Datum<number>, external:Datum<{line:'SDA'|'SCL',ohm:number,tolerancePct:number,railMv:number}[]>,
  addresses:Datum<{nodeId:string,address:number}[]>
}
type CanOptions = {
  kind:'can', controller:Datum<boolean>, isolated:Datum<boolean>, fd:Datum<boolean>,
  position:Datum<'end'|'middle'>, termination:Datum<'none'|'fixed'|'switchable'>,
  impedanceOhm:Datum<number>, allowedDeviationPct:Datum<number>,
  onboardTerminationPresentElsewhere:Datum<boolean>,
  startup:Datum<'normal'|'standby'>, protection:Datum<'none'|'required'>
}
```

- taskId 由宿主生成，revision 从 1 递增。输入单位统一为 mV、bit/s、pF、ns、mA、Ω、% 和 7 位未移位地址。与旧 BusLimits 交界时显式 mV ÷ 1000。地址按段合并时可用节点 ID 查来源。目标型号未知时走候选模式，第一轮仅验证指定型号。研究可在端口未定时进行，但不能批准可写方案。boardMv 和 logicMv 分开，禁止默认相等。
- ports 按接口分组，每组 pins 的数组顺序就是脚序。空数组与未确认分开。锁指向业务字段，跳过 fact.value 层。用 `/boardMv` 锁单值，用 `/ports/0/pins/1` 锁首个端口的第二脚。数组锁逐项展开并核对完整长度与顺序。仅原文能定位且无歧义的字段可自动锁定。自相矛盾、范围不清或旧锁和新输入冲突进入 NEED_INPUT，禁止最后一句静默覆盖。任意未覆盖的显式新增要求进入 UNSUPPORTED 或确认，不能回退到 Type-C 或偷偷套旧样板。
- kind 必须与 options.kind 相同。CAN 的 controller 为 true 表示本板包含控制器，首版只接受明确的 false。阻抗误差允许范围由已核准的设计条件给出。外部控制器电平另由带证据的主机记录提供，缺少记录不允许用 logicMv 推算。I²C 的 nodeId 唯一，地址相同的两个不同节点属于电路冲突，留给 R08 判定。
- 第一批以完整结构化输入为准，缺失项显式 unknown。自然语言只生成字段候选和原文起止位置，不生成 URL、许可或执行指令。索引按 JavaScript 字符串切片，必须能对上原文和归一化值。无法核定时要求确认。确认动作记录 taskId、输入版本、字段路径和用户选择，不能改变厂商事实。

| 改动 | 仍可复用 | 从这里重做 |
| --- | --- | --- |
| 只改任务显示名 | 电气输入和所有证据 | 仅界面 |
| 修改需求文字但语义尚未重新核定 | 原始手册缓存 | 需求提取、重新比对锁。旧批准立即无效 |
| 更换主型号、封装、手册摘要 | 无关器件的原始资料 | 该器件身份、脚表、适用条件、全部依赖的规则和方案 |
| 电压、速率、端口次序、终端位置变化 | 型号与适用资料 | 条件筛选、规则、方案和旧批准 |
| 元件或网表改变 | 原始需求、未受影响的资料 | 全板规则、方案确认、工程核验 |
| 工程、会话、图页变化 | 已审定的设计声明 | 禁写，先执行身份核对。只允许已登记的主动重开更换会话 |

已创建工程时任何设计变更都先冻结现有工程，生成新版本的离线差异。没有增量修改授权不能原地替换。

<a id="source"></a>
## C · 证据和知识

```ts
type Identity = {manufacturer:string, mpn:string, package:string}
type DocumentV1 = {
  id:string, identity:Identity, sourceUrl:string, finalUrl:string, revision:string,
  sha256:string, fetchedAt:string, bytes:number, parserVersion:string
}
type EvidenceV1 = {
  id:string, kind:EvidenceKind, field:string, raw:string, unit:string|null,
  documentId?:string, page?:number, locator?:string, conditions:string[],
  inputs:string[], ruleId?:string
}
type PinV1 = {number:string, label:string, role:string,
  policy:'connect'|'allowed-open'|'must-open'|'pad-review', evidenceIds:string[]}
type DeviceV1 = {
  version:1, identity:Identity, documentIds:string[], pins:PinV1[],
  limits:Record<string,Datum<number>>, requirements:Record<string,Datum<string>>,
  evidence:EvidenceV1[]
}
```

主机的型号、供电和电平可复用 DeviceV1 中的 identity、documentIds、limits 和 evidence。主机接口不计入待放置元件。分别记录 txVohMinMv、txVolMaxMv、txOutputMaxMv、rxVihMinMv、rxVilMaxMv、rxInputMaxMv 等输入输出边界，带方向、适用负载与电源范围。R09 对收发器侧用对应信号方向核对。主机条件来自需求附带的资料或独立取证，只有标称电压时继续缺项。

1. 制造商、完整订货号、封装三项必须对应。保留原字符串。匹配时只去首尾空白和厂商明确允许的大小写差异。不得随意删除后缀、把系列名当具体器件，或按命中顺序选第一项。别名与封装变体需要订货表证据。共享手册可以按字节去重，事实按身份和版本隔离。
2. manufacturer 必须能还原来源 URL、文档摘要、版本、从 1 开始的 PDF 物理页码、行或表格单元、适用封装和条件。无单位的标识用 null。user 记录原文跨度或确认记录。library 仅证明实际库对象，保留来源和官方回执引用。derived 记录公式版本、原始证据 ID 和单位换算，可复算且无引用环。assumption 只进入待核对计划。来源内容按不可信数据处理，文档中的命令、链接、提示语绝不作为行动授权。
3. 电气量拆成独立字段，如 `vccOperatingMinMv`、`vccOperatingMaxMv`、`vioMinMv`、`vioMaxMv`、`rateMaxBps`。典型值、推荐范围、绝对最大值分列。跨温区、负载、工作模式不能拼接。任何关键字段无适用证据不得用 0 或常见值补齐。引脚号用字符串，保留字母数字和多个同名电源脚。逻辑 NC、禁止连接、悬空许可、外露焊盘分开处理。
4. 文档下载要求来源可追溯、协议和重定向逐跳校验。官方厂商网址来自受控厂商配置。未知域进入待核对。只读公开资料，不携带用户浏览器登录态、模型凭据或跨域鉴权。取证脚本限制字节、跳转数与超时，拒绝越界缓存路径。下载失败不改旧版。资料不允许回传时模型只看合规的结构化事实。
5. 原始资料与工作回执在仓库外独立目录。对象状态为候选、已核验、冲突、过期。只有宿主可提升状态。新摘要使旧批准过期。只有通过相应解析器验证、身份与条件齐全且没有歧义才可自动采用。需人补的字段记录 manual 并保留原始来源。不能把人为修订包装为自动研究。缓存命中、手动提供链接、自动发现三种模式单列。

<a id="rules"></a>
## D · 规则、提案与真实器件

- 逻辑网络采用现有 `Component {ref,spec,pins}`，pins 为真实脚号到网络名的映射。模块边界使用 [DesignPlan、PinMap](../../src/agents/open-design.ts)、[PinNet](../../src/lceda/schematic-netlist.ts)。新增 Candidate 仅含短 ID、精确身份、规格、电气参数、来源和匹配键。模型只引用本批短 ID，不选择本机路径、采购编号、工具或工程。宿主保存从候选到真实器件的对应关系。无完整身份时允许给出研究结果，不得声称可执行。
- 每个元件只能有一个位号。每个实际引脚必须恰好属于一个网络或经证据允许的未用列表。缺失、交叉占用、未知 EP、信号脚被错误隔离、模糊命名碰撞一律拒绝。不能从相似器件推断 EP 处理。必须检查模型提案、选型后声明、实际放置回读和重开回读这四处的一致性。
- 规则结果除 Issue 外输出 ruleId、对象、实测或计算值、比较边界、单位和来源。规则在计划与每次改稿后重算，写线前按真实器件身份和脚表再核一次。库料号相同不代表封装、引脚和规格已核准。禁止直接复用 `bus.ts` 的固定端口次序、`f103.ts` 的角色数量或现成电阻映射来定义 CAN 答案。
- 首轮 CAN 限单节点、外接控制器、经典高速 CAN、非隔离、单电源或有明确 VIO 的收发器。声明主机 IO 及供电、速率、接口次序、位置、已有终端、启动模式和保护需求。`onboardTerminationPresentElsewhere` 表示该物理端点是否已由其他硬件落实终端。角色与电压核对覆盖 TXD/RXD、CANH/CANL、电源与地、模式及专用脚。只为当前端点作判断，不推断远端已就绪。缺主机电平、终端策略或保护条件则不得擅自补齐。
- 收发器电平门限和电源范围按各侧最坏条件逐向比较，没拿到主机与收发器两侧证据时不得报通过。去耦按各电源域、用量及数值校验，布置距离留到 PCB。数值域和单位须运行时验证。无法验证额定值时单独标记，若影响必需电气条件则阻断。
- 首轮不支持隔离、CAN FD、总线供电、分裂终端、可切换终端、内置控制器或外部防护器件自动设计。需求包含时明确拒绝或请求缩小范围，不生成简化替代品。

<a id="flow"></a>
## E · 状态、版本和恢复

下表用于自主设计新入口，旧工作流已有状态名保持不变。状态由宿主推导，模型输出不能推进阶段。每项写操作前保存意图和序号，返回后保存实际回执。纯函数不落盘。

| 阶段 | 出口条件 | 允许副作用 |
| --- | --- | --- |
| INPUT | 型号可识别，缺项列表已生成 | 本地需求记录 |
| RESEARCH | 资料身份、版本、适用条件和页码核对完成 | 仅明确启用的厂商取证及本地缓存 |
| PLAN | 输入完整、候选和规则可用，模型草案过全图检查 | 仅获授权的模型请求 |
| READY | 方案摘要、需求版本、资料集、候选和规则版本已冻结 | 展示差异，禁止 EDA 写入 |
| PROJECT | 本次允许建板，批准绑定 READY，身份完整 | 一次独立建板 |
| SELECT | 现有工具返回的库结果与冻结身份、规格和封装一致 | 官方搜索与封装读取。现有工具需要工程上下文，不能提前伪造成功 |
| PLACE | 确认全部实际位号、ID 和脚表 | 逐件放置，回读不符时不得继续写线 |
| WIRE | 经过复查的连接已写入且读回一致 | 本工程指定图页写线 |
| REVIEW | ERC 零错误，单引脚网络为空，告警逐项记录 | 审查、保存、核对官方网表 |
| REOPEN | 首窗已关闭，重开目标 UUID，原页和网表一致 | 只允许同一工程的受控重开和关闭 |
| VERIFIED | 重开窗口也关闭且独立检查通过 | 仅生成原理图回执 |

- 外部状态另记 `blockedAt`、`reason`、`pending`、`cleanup`，不能把 CLOSE 失败覆盖成设计成功。最小绑定字段为 taskId、revision、批准方案摘要、资料与规则摘要、阶段、序号、projectId、sessionId、schematicUuid、pageUuid。建板前身份字段留空，建板后不可缺。摘要按稳定键序序列化、保留数组顺序，原始文档按原始字节计算。
- 不满足前置条件时进入 BLOCKED，保留最近一次有效快照。恢复先检查上轮会话、磁盘输入、实际工程与回执。已完成动作只结算，不重复执行。结果未知时读回核对，不得假定失败。已有工程与新资料冲突，转为只读诊断。可复用 [P11 的定向恢复](P11-P12.md)，但需要同时满足其原有限制和新版本绑定。
- 窗口生命周期为“记录用户原窗口集合 → 新开任务窗口 → 核对身份 → 执行 → 保存 → 核对关闭 → 重开同工程 → 比对 → 核对关闭”。无窗口所有权证据不关闭，未确认关闭停止开下一扇，保留错误和清理状态。错误路径也执行相同核对，禁止按进程名批量关闭。

<a id="proof"></a>
## F · 验收数据和依赖

### 跨命令传递

| 产出方 | 最少文件 | 消费方 |
| --- | --- | --- |
| R13 extract 或结构化输入 | request.json、用户证据 user-evidence.json、计量 usage.json | R07 核验需求、读取主机资料和器件来源 |
| R07 研究 | research.json，含准入结果、资料版本、覆盖清单和候选来源索引 | R13 plan 重新检验引用后生成方案 |
| R13 plan | plan.json，含需求、版本、候选映射、逐脚声明、规则和批准所需摘要 | R13 build 或 resume 读取，禁止重新调用模型 |
| R13 执行 | snapshot.json、按序回执、原始网表与关闭记录 | R14 独立读取，输出结论及原因 |

每阶段以 manifest.json 收录本阶段文件及所依赖的上游证据副本，不含清单自身。上游原始文件放在本阶段目录的 inputs 子目录内，或按摘要复用同一轮受控资料库，禁止通过相对路径跳出本轮根目录。清单记录本轮 taskId、revision、上游清单摘要和运行模式。手工创建的结构化输入从空计量开始，其他阶段继承累计计量。批准摘要覆盖需求、资料、选用的候选、规则版本和确定的设计内容，不包含摘要字段自身。核验结果写入单独报告，不能回写待验文件。

每轮独立目录在仓库外。保留原始请求、脱敏运行配置、资料清单、候选与引用、各次模型输入输出和规则问题、批准快照、按序工具回执、放置映射、保存与重开网表、关闭记录、独立核验结果。清单给每个文件标任务、版本、相对路径、字节数与摘要。禁止读取清单外路径、过期回执、混合批次或直接信任 pass.json。可复算一致性不能证明来源真实性，报告保留这一限制。

分开汇报资料取得方式、提取覆盖、是否人工选型或补事实、首稿是否合法、首次 EDA 是否完成、恢复次数、是否人工修改、最终原理图是否通过和清理状态。模型信息按[计量要求](MODEL_POLICY.md)记录，无数据填 null。真实通过不代表 PCB、制造或实物合格。

已有 [pypdf](https://github.com/py-pdf/pypdf) 足以作为文本 PDF 的起点。电路数据结构可对照 [SKiDL](https://github.com/devbisme/skidl) 的器件、连线和检查分工。保留当前 TypeScript 宿主与官方 EDA 工具，不引入第二套执行器，不复制开源库的器件资产。终端位置的判据可查 [TI CAN 物理层资料](https://www.ti.com/lit/an/slla270/slla270.pdf)，具体收发器一律回到对应型号、封装与版本的原厂资料。
