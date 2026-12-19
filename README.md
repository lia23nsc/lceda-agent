# 许愿式硬件开发 Agent（嘉立创EDA 可接入）

> **自主原理图实验**　[STM32F103C8T6 最小系统](docs/development/P12.md)支持按原厂资料核对关键引脚、按设计约束纠正模型方案，并在真实工程重开后复核网表。[通用原理图流程](docs/development/P11-P12.md)可以尝试其他器件组合，尚未覆盖任意芯片的电气要求或自动完成通用 PCB。下文的端到端能力描述包含长期目标。

> **P10 数据边界**　官方工作流只搜索官方客户端器件。下方器件池数据量和采集脚本属于早期开发记录，网页采集、随仓目录与默认缓存现已按来源限制。请先读[数据隔离与验收](docs/development/P10.md)。源码许可不覆盖未获授权的第三方数据。

## 许可

本项目自有代码和文档采用 [Apache License 2.0](LICENSE)。第三方材料保留各自的许可。仓库中的 [EasyEDA Format Skill](vendor/easyeda-format-skill-main/LICENSE) 及其压缩包 `vendor/efs.zip` 采用 MIT 许可，版权归 EasyEDA 所有。再分发这些材料时请保留原版权和许可声明。

> **开发接手**　从 [M1 工作流与任务队列](docs/development/ROADMAP.md) 开始。当前代码状态看 [交接记录](HANDOFF.md)。下文的旧版测试计数与部分示例来自早期文件生成路径。

从一句产品构想出发，自动拆解功能指标、选型、成本与结构约束，端到端产出**可编辑**的原理图 / PCB / BOM / 制造文件；
需求变更时在原工程上**精准增量改版**，保留已锁定的设计约束，并闭环复验 ERC、可制造性、受影响关键指标。

**内核独立于嘉立创EDA，装不装都能出货。**

---

## 离线复核 Type-C 自动选型工程

可追加规则 JSON 文件核对接口朝向和突出量、电源及地线最小宽度、去耦电容两端的焊盘距离。见[规则示例与测量边界](docs/development/POWER_RULES.md)。逐项检查输出中的 `checks`，缺证据时为 `unknown`。

运行 `node src/cli.ts agent power-review "<已验收目录>"`，无需打开嘉立创或调用模型。命令复核交付证据，从最终 Gerber 的单个矩形 GKO 板框和贴片表读取 J1 中心到四边的距离（mm）。目前只支持本流程导出的毫米制 4.5 坐标格式及制表符分隔的贴片表。

`padExits` 汇总最后一次布线回执，缺失时为 null。命令成功只表示生成了报告。请检查斜出和未知数量，并结合连接器机械图核对朝向、外壳开口和插拔空间。中心距离无法判定接口是否可用。

## 多路电源规划与已验收模块复用

先运行 `node src/cli.ts agent power-plan docs/development/power-example.json`，只做本地检查，不调用模型或创建工程。示例采用 P1 输出 3.3 V、P2 输出 5 V 的两组独立排针。输入上限 100 mA，两路按 50 mA 与 30 mA 计算，未加指示灯时余量 20 mA。

使用 `--from` 从已验收工程继承可选功能，使用 `--build` 创建新工程。具体命令、可生成的电路、原理图直出与 PCB 出线检查的适用范围见[电源板规则](docs/development/POWER_RULES.md)。不支持的电路可以用 `--budget-only` 单独检查输入输出理想功率。

## Type-C 5V 取电板、可选电源指示灯与滤波电容

使用 Node.js 22.18+ 或 24、已登录的嘉立创 EDA 专业版桌面客户端和已配置的模型服务。以下命令会真实请求模型、创建新工程并导出制造文件。每次使用新目录。

```powershell
node src/cli.ts agent typec-reference projects/typec-led --auto-parts --require-fab --goal "设计一块 USB-C 5V 取电板，增加一个电源指示灯，2P 排针输出，无需数据和 PD。"
```

预期完成 18 步，含 6 个器件、5 条网络。默认红色 0603 LED 与 1 kΩ 电阻串联，按标称 2 V 压降估算电流 3 mA。LED 极性来自库符号，输出仍为 1 脚 VBUS、2 脚 GND。删除“增加一个电源指示灯，”后仍走 4 器件、4 网、16 步流程。仅覆盖上述受限需求，未验证额定负载与实物亮度。

在需求的“2P 排针输出”前添加“增加一个滤波电容，”，会在 VBUS 与 GND 间并联 C1。宿主按 1 µF、16 V、X7R、0603 筛选双脚器件。仅带电容时为 5 件 4 网 17 步，同时带灯为 7 件 5 网 19 步。自定义容量与多颗电容暂不支持。实际纹波、直流偏压下的有效电容和插拔响应尚未实测。

离线检查可运行 `node --test tests/typec-indicator.test.ts tests/typec-filter.test.ts`。双端点真实验收使用云端 qwen-flash 和本机 Ollama qwen2.5:7b，各建一个工程，按轮关闭验收窗口。结果写入指定目录中的独立批次。

```powershell
node scripts/e2e-typec-providers.ts ../typec-acceptance/p702 --indicator --filter-cap
```

### 5 V 输入、3.3 V 稳压输出

```powershell
node src/cli.ts agent typec-reference projects/typec-ldo --auto-parts --require-fab --goal "设计一块 USB-C 5V 取电板，3.3V 稳压输出，负载 50mA，2P 排针输出，无需数据和 PD。"
```

负载按 3.3 V 输出侧整数毫安填写，参考设计仅接受 1–100 mA。缺少负载会在模型请求和建工程前返回 CONFIRM_REQUIRED。此模式将 P1 的 1 脚切换为 3V3，2 脚仍接地。U1 使用 MCP1700T-3302E/TT，输入 C1、输出 C2 各 1 µF，指定滤波时复用 C1。可选电源指示灯仍接在输入侧。

工程目录的 requirements.json 中 regulatorBudget 记录估算。假定输入 4.75–5.25 V、环境 40 °C，按标称输出及负载计算压差损耗，忽略静态电流。参考 [Microchip 数据手册 DS20001826F](https://www.microchip.com/content/dam/mchp/documents/APID/ProductDocuments/DataSheets/MCP1700-Data-Sheet-20001826F.pdf) 的 350 mV 压差和四层测试板 212 °C/W 热阻。实际输入范围、有效电容、瞬态、布局散热及结温须另行验证。单轮验收使用已配置的模型和新工程目录运行 `node scripts/e2e-typec-agent.ts ../typec-acceptance/p703 --natural --ldo`。

## 当前状态

| 层 | 状态 |
|---|---|
| Agent 框架（内核 + 工具 + MCP + CLI） | ✅ **已落地**，147 个测试通过 |
| 工具契约（12 个） | ✅ 10 个已实现，2 个明确标未实现 |
| `.eprj3` 编译（原理图） | ✅ 产物过官方校验器 `ok:true`（0 error / 0 warning） |
| 可复现性 | ✅ 同 seed 两次生成字节一致 |
| **自动保存与回滚** | ✅ 每步自动快照（内容寻址去重），可列表 / 比较 / 回滚 |
| 选型引擎 | ✅ 剪枝 / 兼容性 / 帕累托 / 三档 / 淘汰理由 |
| 价格层 | ✅ LCSC 国际站实时阶梯（USD）+ 手工 CNY 表 + 快照 + 汇率折算 |
| 器件库层（三件套） | ✅ 官方库 → SYMBOL+FOOTPRINT+DEVICE，内嵌且自包含 |
| 器件池 | ✅ 402 个（基础库 351 + 常用件 51） |
| **Agent 智能层** | ✅ Spec→选型→连线 三处模型决策，链路已通 |
| 自动连线 | ✅ 网络表 → WIRE/LINE/NET 标签 |
| 网表推导 + ERC | ✅ 已通：从图元反推网表，5 条电气规则 |
| PCB 生成 | ✅ 已通：板框 + 层定义 + 焊盘 + 网格布局 |
| 增量改版 | ✅ 已通：变更计划 + 指纹对比 + 零 diff 判定 |
| DRC / DFM | ✅ 已通：焊盘间距/板边/线宽 + 六站工艺表判定 |
| 指标复验 | ⏳ 未实现（`verify` 明确标 SKIP，不冒充通过） |
| 人工改动吸收 | ✅ `wish_absorb` 已可用 |
| 审阅 UI | ✅ `ui/report.html` 单文件零外链（数据契约 v2 待落盘） |

---

## 快速开始

```bash
# 无需 npm install（Node ≥22 原生跑 TypeScript，零运行时依赖）

node src/cli.ts init projects/demo      # 创建工程
node src/cli.ts run  projects/demo      # 生成 → 校验 → 导出
node src/cli.ts status projects/demo    # 看 rev / 锁定约束 / 产物
node src/cli.ts tools                   # 列出 12 个工具及实现状态
node src/cli.ts mcp  projects/demo      # 以 MCP Server 启动（stdio）
```

`run` 的真实输出：

```
▶ 工程: .../projects/agent-demo
▶ 执行流水线
  [0] wish_gen_schematic → ok (3ms)
  [1] wish_verify → ok (64ms)
  [2] wish_export → ok (62ms)

✔ 完成，共 3 步
  产物: proj.eprj3
  修订: rev 1
```

---

## 价格快照（每 30 分钟自动刷新）

器件价格与库存是选型与成本模型的外部变量，隔夜就可能变。`scripts/refresh-prices.ts` 按 watchlist 拉取立创价格阶梯并落快照。

```bash
node scripts/refresh-prices.ts                 # 按 prices/watchlist.json 刷新
node scripts/refresh-prices.ts --codes C8734   # 只刷指定料号
node scripts/refresh-prices.ts --json          # 机器可读（定时任务用）
```

输出实例：

```
▶ 刷新 4 个料号 → 成功 4，失败 0
  价格与库存均无变化。
```

有变化时：

```
  检测到 2 处变化：
    C8734 price1: 1.4605 USD → 1.5202 USD (+4.09%)
    C8734 stock: 41455 → 38010
  变更日志: prices/changes.jsonl
  注意：价格变化不会自动改设计，需人工确认是否重算成本/换料。
```

**存储**

| 路径 | 内容 |
|---|---|
| `~/.wish/partlib/<C码>.json` | 每料号的最新快照（含阶梯、库存、MOQ、抓取时间） |
| `prices/latest.json` | 本轮刷新结果汇总 |
| `prices/changes.jsonl` | 只记录**实际变化**（追加写，供回溯） |
| `prices/watchlist.json` | 跟踪清单，新选定器件追加一项即可 |

**三条安全约束**

1. **失败不中断**：单个料号失败只记一笔，其余继续。
2. **只写快照，不改工程**：价格变化不会自动改设计，只产生"待评估"提示——成本模型是否重算由人决定。
3. **有变化才写日志**：避免变更日志被"无变化"记录淹没。

**定时任务**：`schedule-ca599858-afee-42f9-b02b-d4031110a116`，每 30 分钟执行一次；无变化只回一行，有变化列表并提示人工确认。

**已知事实**：`prices/watchlist.json` 里的 C 码均为真实料号（已用接口核验）。`examples/` 下 mock 数据中的部分料号（如 `C12345`、`C165948`）是为演示虚构的，不要用于真实下单。

---

## 知识来源（两条独立路径，互不混用）

| 路径 | 来源 | 学到什么 | 不学什么 |
|---|---|---|---|
| **需求侧** | 立创开源广场（oshwhub.com）公开元数据 | 什么品类受欢迎、常见功能组合、技术关键词 | ~~原理图 / PCB / BOM~~（需登录与项目授权，匿名拿不到） |
| **器件侧** | 嘉立创官方库（`easyeda.com/api/products/{C码}/components`） | 符号矢量行、封装矢量行、封装名、MOQ、库存、价格阶梯、基础库/扩展库标记 | — |

```bash
node scripts/learn-oshwhub.ts     # 采集公开项目元数据 → knowledge/oshwhub-projects.json
node scripts/extract-dfm.ts       # 提取工艺能力 → rules/dfm-jlc-{cn,global}.yaml
```

**明确不做**：不读取、不解析用户本地的 `.epro2` / `.epru` 工程文件。所有知识来自公开接口与公开页面。

实测边界（2026-12）：

- ✅ 首页 SSR 的项目卡片 + `GET /api/project/{uuid}`
- ❌ 列表/搜索 API 返回 `code:104001`（需签名）
- ❌ 工程源文件与 BOM（需登录 + 项目授权）

---

## 三层器件库

器件数据不能"全量预建"（扩展库 733 万、天天变价、与可复现冲突），也不能"纯按需"（离线不可用、无广度）。按数据形态分三层：

| 层 | 内容 | 规模 | 存储 | 状态 |
|---|---|---|---|---|
| **① 有界预建** | 立创基础库全量 | **351 个**（实测有界） | `library/base-parts.json`，**306 KB** | ✅ 已建 |
| **② 按需拉取** | 扩展库 | 733 万 | 接口实时 + 本地 TTL 缓存 | ✅ 已通 |
| **③ 工程内冻结** | 选中器件的三件套 | 每板 20–50 个 | 内嵌 `.eprj3` | ✅ 已通 |

```bash
node scripts/build-base-library.ts                 # 预建第一层（元数据）
node scripts/build-base-library.ts --with-graphics # 连符号/封装一起缓存
```

### 基础库实测分布（351 个）

| 分类 | 数量 | 占比 |
|---|---|---|
| Chip Resistor（贴片电阻） | 182 | 51.9% |
| MLCC（贴片电容） | 88 | 25.1% |
| Bipolar (BJT) | 11 | 3.1% |
| Crystals / LED / Schottky | 各 6 | 5.1% |
| LDO 稳压器 | 6 | 1.7% |
| Ferrite Beads / MOSFETs / 开关二极管 | 各 4 | 3.4% |
| …其余 | — | — |

> **关键事实：基础库里一个 MCU 都没有。**
> 被动件（电阻+电容）占 **77%**，LDO 只有 6 个。
> 也就是说：**免上料费只对被动件成立，主控与接口器件必然走扩展库。**
> 成本模型必须以此为前提，不能假设"全部用基础库就能免上料费"。

历史快照用于离线筛选及成本估算，公开再分发范围仍待核实。

## 器件构建：官方库 → 可编辑工程

```bash
node scripts/build-part.ts C8734 C82942 C17414    # 批量构建三件套
```

工具侧：

```ts
wish_gen_schematic({ parts: ['C8734', 'C82942', 'C5187472'] })
→ 3 器件 / 402 条记录 / 132 KB，schema 层 0 error 0 warning
```

实测（三种封装）：

| C 码 | 器件 | 封装 | 符号 | 焊盘 | 记录数 | 校验 |
|---|---|---|---|---|---|---|
| C82942 | ME6211C33M5G-N | SOT-23-5 | 5 引脚 | 5 | 41 | ✅ 0/0/0 |
| C17414 | 0805W8F1002T5E | R0805 | 2 引脚 | 2 | 29 | ✅ 0/0/0 |
| C8734 | STM32F103C8T6 | LQFP-48 | 48 引脚 | 48 | 257 | ✅ 0/0/0 |

**转换要点**

| 项 | 处理 |
|---|---|
| 符号单位 | 0.01 inch，与 eprj3 SCH 族一致，1:1 |
| 封装单位 | 标准格式 0.01 inch → eprj3 FOOTPRINT **mil**，**×10** |
| 封装坐标 | 标准格式是**画布绝对坐标**，必须减 BBox 中心，否则焊盘跑到几千 mil 外 |
| 符号坐标 | 归一化到 BBox 中心，且 Y 轴翻转（EasyEDA 向下 → eprj3 向上） |
| 引脚角 | `文件值 = 模型角 + 180` |
| `CIRCLE` | **不属于 FOOTPRINT 文档类型**，定位孔/Mark 点跳过并告警 |
| 未映射层（99/100） | 跳过并告警，不猜 |
| `ARC` / `SVGNODE` | 跳过并计入 warnings，不静默丢弃 |

几何自检（换算正确性的证据）：SOT-23-5 焊盘间距 37.4mil = 0.95mm ✓；LQFP-48 间距 19.69mil = 0.5mm ✓；0805 间距 78.74mil = 2.0mm ✓。

---

## Agent 链路（真模型，本机凭据）

```bash
wish build "做一个USB-C供电的桌面氛围灯，触摸调光，40×30mm，BOM 15元，量100片"
```

六步，每一步都有模型决策 + 工程校验：

| 步骤 | 谁做 | 产出 |
|---|---|---|
| 1 需求 → Spec | 模型 | 功能块 / 指标+容差 / 结构 / 成本 |
| 2 Spec → 器件选型 | 模型（从 402 个真实 C 码里挑） | 器件清单 + 缺口说明 |
| 2.5 配套件补齐 | **规则**（去耦/限流/上拉） | 100nF、10uF、1kΩ、10kΩ |
| 3 连线规划 | 模型 | 网络表（引脚级） |
| 4 生成原理图 | 工程 | SYMBOL+FOOTPRINT+DEVICE+WIRE |
| 5 生成 PCB | 工程 | 板框+层+焊盘 |
| 6 校验与导出 | 工程 | schema/ERC/DRC/DFM + MANIFEST |

实测输出（一次真实运行）：

```
[2/6] Spec → 器件选型
      f-power-input  C5446      SOT-23 LDO，3.3V/300mA，库存超10万
      f-mcu          C5346354   SOP-8 CH32V003J4M6，触摸+PWM，尺寸小
      f-led-driver   C10487     SI2301 P-MOS，SOT-23 占位小
      ⚠ 缺口 2 项：基础库无 RGBW 恒流驱动 IC；触摸需专用 IP
      + C100        去耦电容 100nF（为 CH31）
[3/6] 连线规划   ✔ 6 个网络（VBUS_5V / VCC_3V3 / GND / TOUCH_PAD …）
[4/6] 生成原理图 ✔ 4 器件 / 175 记录 / 3 网络 6 段
[5/6] 生成 PCB   ✔ 16 焊盘 / 板 40×30mm
[6/6] 校验       schema✔  erc✘1error  pcb✔  fab✔
```

那条 ERC error 是真缺陷：模型把触摸电阻一端接了 MCU，另一端悬空 → `ERC_UNDRIVEN_INPUT`。

### 三道防幻觉机制

1. **候选池约束**：模型只能从真实存在的 402 个 C 码里挑，编造的会被拒绝并反馈重试
2. **带错误码重试**：Spec / 选型 / 连线三处都带上一轮的具体错误重试（最多 3 次）
3. **确定性兜底**：配套件由规则补，不交给模型；引脚类型从名称推断（官方库多为 UNDEFINED）

### 模型接口与工具调用模式

- `WISH_PROVIDER=deepseek` 使用 DeepSeek。`WISH_PROVIDER=compatible` 使用配置的兼容端点。`WISH_PROVIDER=qwen` 使用已配置的通义千问凭据。
- `WISH_TOOL_MODE=native` 使用端点的原生工具调用，也是默认模式。只提供文本聊天的兼容端点可设为 `text`。
- 切换接口后可运行 `npm run check:provider`，向当前模型发送合成测试数据，核验工具调用和随机标记回填。会产生少量模型调用费用，不读取工程。失败时退出码为 1。
- 从新工程完成并验收制造文件时，可用 `node src/cli.ts agent "<需求>" "<工程目录>" --require-fab`。

### 凭据解析优先级

| 顺序 | 来源 |
|---|---|
| 1 | `DEEPSEEK_API_KEY` → api.deepseek.com |
| 2 | `WISH_OPENAI_KEY` + `WISH_OPENAI_BASE_URL` + `WISH_MODEL` |
| 3 | 本机 `~/.dsh/.credentials.yaml` 的 refs（如通义千问兼容模式） |

只读不写，日志只显示指纹（`sk-ws…FbWV`）。

---

## 自动保存与回滚

每次生成、改版、吸收人工改动都会**自动留一个可回滚的版本**，不需要用户记得手动存档。

```bash
node src/cli.ts snapshots projects/demo      # 列出全部备份
node src/cli.ts snapshot  projects/demo -m "调完电源再改布局前"   # 手动存档
node src/cli.ts diff      projects/demo      # 比较最近两个版本
node src/cli.ts restore   projects/demo 3    # 回滚到 rev 3
node src/cli.ts status    projects/demo      # 看当前版本与备份体积
```

真实输出：

```
  rev   时间                  文件数  大小      原因
    1   2026/12/5 01:46:36        1      0.2KB  init: 创建工程
    2   2026/12/5 01:46:36        3      6.1KB  rev1: gen:原理图
    3   2026/12/5 01:46:36        5      7.3KB  rev2: export

仓库: 7 个对象，7.9 KB（内容去重）
```

**存储设计**（`.wish/` 下，不依赖 git）：

```
.wish/objects/<aa>/<sha256>     文件内容，按前两位分桶
.wish/snapshots/0001.json       版本清单：path → sha256
.wish/HEAD                      当前版本号
```

四条行为约定：

1. **内容去重**：只有变化的文件才会新增对象，改一个文件不会让快照翻倍。
2. **空版本不落盘**：内容与上一版完全一致时不产生新 rev，避免"每跑一次多一版"的噪声。
3. **回滚前自动安全备份**：`restore` 会先给当前状态存一份，回滚本身不会变成不可逆操作。
4. **回滚是完整视图**：该版本里不存在的文件会被删除，而不是只覆盖同名文件。

`gc(keep=N)` 可只保留最近 N 个快照并回收孤立对象（默认 CLI 未自动触发，需要时调用）。

---

## 架构：一个内核 + 三个薄壳

```
wish CLI ──┐
MCP 宿主 ──┼──▶  ToolRegistry（12 个工具）
文件监听 ──┘        │
                     ├─ SelectionEngine   剪枝 / 兼容性 / 帕累托
                     ├─ Emitter           IR → eprj3 图元
                     ├─ Checkers          schema / erc / drc / dfm / metrics
                     └─ CostEngine        阶梯落档 / 币种 / 汇率 / 跳档建议
```

**LLM 只做两件事**：听懂人话、解释权衡。其余全是确定性代码——所以同一句话跑两次结果一样，可以进 CI。

---

## 12 个工具

| 工具 | 状态 | 说明 |
|---|---|---|
| `wish_spec_new` | ✅ | 接收结构化规格作为需求基线 |
| `wish_spec_validate` | ✅ | 指标必须有容差、推断值必须有依据 |
| `wish_select` | ✅ | 硬约束剪枝 → 兼容性 → 帕累托 → 三档 |
| `wish_select_reweight` | ⏳ | 改权重重算（不重生成设计） |
| `wish_gen_schematic` | ✅ | IR → eprj3 原理图图元 |
| `wish_gen_pcb` | ⏳ | 布局 + 布线 + 铺铜 |
| `wish_verify` | ✅ | 六层门禁（当前仅 schema 层实现） |
| `wish_change` | ⏳ | 变更意图 → 约束求交 → 变更集 |
| `wish_apply_change` | ⏳ | 应用变更集并复验 |
| `wish_absorb` | ✅ | ticket 差异定位人工改动 → soft lock |
| `wish_export` | ✅ | 产物包 + MANIFEST（SHA256 + 复现命令） |
| `wish_render` | ⏳ | 原理图/PCB 转 SVG |

未实现的工具在 `tools/list` 里可见，调用返回 `TOOL_NOT_IMPLEMENTED`——**不返回假数据**。

---

## 目录

```
src/
├─ agent/            框架：types（工具契约）· session（工程上下文）· loop（AgentLoop / Pipeline）
├─ tools/            12 个工具的注册与实现
├─ mcp/              MCP Server（stdio，手写 JSON-RPC 2.0，零依赖）
├─ cli.ts            wish 命令入口
├─ ir/               Spec IR · 单位换算（mm ↔ 0.01inch / mil）
├─ lib/eprj3/        记录流 · 文档构建器 · 语义派生 id · 官方校验器封装
├─ lib/partlib/      器件客户端 · 价格阶梯 · 缓存 · 手工价 · 多源编排
├─ kernel/
│   ├─ emitter/      图元生成
│   └─ selection/    选型决策引擎
scripts/             m0 · validate · verify-all · repro-check · price-sync · ci-gate
ui/report.html       审阅台（单文件、零外链）
docs/                规划、决策、交付形态、验证体系
research/            调研证据
```

---

## 关键设计（为什么这样做）

1. **`eprj3` 是契约，不是输出格式。** 它是唯一能承载「库绑定 + 图元几何 + 设计规则 + 版本历史」的载体；append-only 日志天然支持增量改版。
2. **id 由语义路径派生，不用随机 uuid。** 这是"未受影响区域零 diff"的可判定前提。
3. **金额必须带币种。** LCSC 国际站是 USD、立创商城是 CNY，混用会让成本模型差 6~7 倍。
4. **价格是阶梯不是单值。** 成本必须按采购量落档，并提示"买 250 比买 100 更便宜"。
5. **检查器返回统一 `Diagnostic`。** 每条诊断带 `code / 位置 / 证据 / fixHint`，可定位、可统计、可进 CI。
6. **未实现的层明确标 SKIP。** 验证体系最大的谎言就是把没测的算成绿。

---

## 验证

```bash
node --test tests/*.test.ts      # 44 个测试
node scripts/verify-all.ts       # 阳性 + 对抗样本 + 可复现
node scripts/repro-check.ts      # 同 seed 字节一致
node scripts/ci-gate.ts          # 门禁：类型 → 单测 → 格式
```

`verify-all` 当前：**4 通过 / 0 失败 / 5 未实现**，且明确打印"SKIP 不代表通过"。

---

## 合规（A 档）

- 运行时**零第三方依赖**
- 唯一第三方资产：官方 `easyeda-format-skill`（**MIT**），仅作开发期格式校验
- 不使用 GPL 代码；Freerouting 仅作独立进程对照基线
- 器件数据来源在报价的 `source / fetchedAt / freshness` 中可追溯
