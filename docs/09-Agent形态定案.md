# 09 · Agent 形态定案（对齐 Codex / DSH 这类宿主）

> 用户诉求：**形态要像 Codex、DeepSeek Harness 那样**——对话式、能调工具、能读写文件、能跑命令。
> 本文回答：照这个形态设计后，**最终交付什么**。
> 与 `07-交付形态与验证体系.md` 的关系：07 讲产物，本文讲客户端形态。两者不冲突，07 的产物包是本文形态的输出。

---

## 一、先拆参照物：Codex / DSH 其实是四层

| 层 | 内容 | 是否通用 | 我们该做什么 |
|---|---|---|---|
| L1 模型调用 | 上下文管理、工具调用协议、流式 | 通用 | ❌ 不自研 |
| L2 Agent 循环 | 计划-执行-观察、重试、中断、会话持久化 | 通用 | ❌ 不自研 |
| L3 工具接口 | 文件、Shell、搜索、MCP | 通用 | ⚠️ 只在需要时加领域工具 |
| L4 领域能力 | **懂 PCB、懂选型、懂工艺** | **垂直** | ✅ **全部自研** |

**结论：前三层是宿主的责任，我们只做第四层。**

把 L1–L3 重写一遍的代价是数万行，换来的是"和现有产品一样但更差"。而 L4 恰恰是市面上所有通用 agent（Codex、DSH、Claude Code）都没有的东西——它们能写 Python，但不知道去耦电容该放多近。

---

## 二、我们交付的五件东西

```
① wish          内核二进制（确定性，零 LLM）
② wish-mcp      MCP Server（把内核暴露成 12 个工具）
③ hw-design     领域资产包（Skill + 拓扑模板 + 规则表 + 对抗样本）
④ 产物包        proj.eprj3 / bom.csv / fab/ / decision.json / verify.md
⑤ 可选 TUI      终端交互壳（若不做，挂宿主即可）
```

### ① `wish` —— 内核 CLI

```bash
wish spec new "USB-C 氛围灯…"      # NL → Spec（可选调模型）
wish select --slot mcu             # 剪枝 → 兼容性 → 帕累托
wish gen --sch --pcb               # IR → eprj3 图元
wish verify --all                  # 五层门禁
wish export --out build/           # 产物包 + MANIFEST
wish change "换低静态电流 LDO"      # 增量改版
wish absorb out/proj.eprj3         # 吸收人工改动（ticket diff）
wish report --html build/r.html    # 自包含报告
```

**特性**：单文件可执行（Node SEA 打包），零运行时依赖，可在 CI 里跑，也可被宿主通过 Shell 调用。

### ② `wish-mcp` —— MCP Server（关键）

这是"像 Codex / DSH"的接入点。任何支持 MCP 的宿主装上它，立刻获得 PCB 设计能力。

```jsonc
// 工具清单（12 个）
wish_spec_new(req)                  → ProductSpec
wish_spec_validate(spec)            → Diagnostic[]
wish_select(slot, constraints)      → SelectResult   // 帕累托 + 三档 + 淘汰理由
wish_select_reweight(weights)       → SelectResult
wish_gen_schematic()                → { eprj3, diagnostics }
wish_gen_pcb()                      → { eprj3, diagnostics }
wish_verify(layers?)                → VerifyReport
wish_change(request, opts)          → ChangePlan
wish_apply_change(plan)             → ApplyResult
wish_absorb(path)                   → { added, changed, removed }
wish_export(formats)                → Artifact[]
wish_render(kind)                   → SVG
```

**设计要点**：每个工具都是**幂等、可重放、返回结构化结果**，绝不返回"我帮你改好了"这种自然语言。宿主的 LLM 负责决策，工具负责执行与校验。

### ③ `hw-design` —— 领域资产包

这是真正的护城河，也是通用 agent 缺的部分：

```
hw-design/
├─ SKILL.md              方法论：先 Spec → 再选型 → 再设计 → 必过五层门禁
├─ templates/            拓扑模板库（LDO 供电 / DCDC / USB-C / MCU 最小系统 / ESD / 电平转换 / LED 驱动）
├─ rules/
│   ├─ jlc-cn.dfm.yaml   嘉立创中国站工艺规则（带 site 维度）
│   ├─ jlc-global.dfm.yaml
│   ├─ level.yaml        电平兼容规则
│   ├─ timing.yaml       时序规则
│   └─ thermal.yaml      热规则
├─ adversarial/          20 个埋错样本（ERC/DRC/DFM/兼容性）
└─ examples/             3 个真实需求 + 期望产物（回归基线）
```

**为什么这部分必须是我们做**：模型再强也不知道"嘉立创中国站最小孔径 0.2mm、海外站 0.2mm 但 BGA 焊盘 0.25 vs 0.20"，也不知道"同封装不同 pinout 不能换料"。这些是资产，不是能力。

### ④ 产物包

见 `07-交付形态与验证体系.md`。这是最终用户真正拿到的东西。

### ⑤ 可选 TUI

若要做"像 Codex 一样的独立客户端"，约 1500 行（`ink`/`blessed`）：对话区 + 工具调用展示 + 进度 + 审批。**但它是最后一块，且可跳过**——挂宿主就能用。

---

## 三、三种宿主选择（按成本排序）

| 方案 | 做法 | 用户得到 | 成本 | 建议 |
|---|---|---|---|---|
| **A. 挂现有宿主** | 本机 DSH / Claude Code / Codex 装 `wish-mcp` + `hw-design` | 立刻可用，界面是宿主的 | **最低** | ✅ **先做这个** |
| **B. 自带 preset** | 给 DSH 写 agent preset（系统提示 + 工具白名单 + 技能） | 开箱即用的"硬件设计模式" | 低 | ✅ 紧随 A |
| **C. 自研 TUI** | ink 终端壳，直连模型 + 调 `wish` | 独立产品，无宿主依赖 | 中 | ⚠️ 客户要求"独立客户端"时再做 |

**关键判断：A + B 就能达到"像 Codex / DSH"的体验。** 因为 Codex 与 DSH 的区别主要在外壳，而用户感知的是"能对话、能干活"，这两点 A/B 都能给。

---

## 四、首次体验路径（3 分钟）

```bash
# 1. 安装（一条命令）
npm i -g wish-cli && wish init

# 2. 在任意 MCP 宿主里注册（以 DSH 为例）
wish mcp install --host dsh

# 3. 对话
> 做一个 USB-C 供电的桌面氛围灯，触摸调光，板子 40×30mm，BOM 控制 15 元，量 100 片
  [wish_spec_new]      → Spec（5 功能块 / 5 指标 / 2 项假设待确认）
  [wish_select]        → 3 个槽位，每槽 3 档方案 + 淘汰理由
  [wish_gen_schematic] → 原理图 18 器件 / 24 网络
  [wish_gen_pcb]       → 布通率 97.3% / DRC 0
  [wish_verify]        → L1 电气 2 error（SDA 缺上拉、0Ω 桥短接）
> 把 SDA 加上拉，R5 改成 10k
  [wish_change...]     → 只改 6 条记录，未受影响区域 0 变化
  [wish_verify]        → 全绿
  [wish_export]        → build/ 五件套 + report.html
```

**用户感知**：这就是一个会做硬件设计的 agent。内核是确定性的，所以它不会瞎编。

---

## 五、最终交付形态（一句话）

> **不是"又一个 Agent 客户端"，而是"一套可被任何 Agent 宿主加载的领域能力包"：
> 内核 CLI + MCP Server + 领域资产包 + 产物包，外壳可选。**
>
> 装进 DSH 就是 DSH 的硬件设计模式；装进 Codex 就是 Codex 的硬件设计模式；单独用 `wish` 就是 CI 里的确定性编译器。

### 交付清单

| 编号 | 交付物 | 形态 | 给谁 |
|---|---|---|---|
| D1 | `wish` 内核 | 单文件可执行 / npm 包 | 所有人（含 CI） |
| D2 | `wish-mcp` | MCP Server（stdio） | Agent 宿主 |
| D3 | `hw-design` | Skill 包 + YAML 资产 | Agent 宿主 / 人 |
| D4 | 产物包规范 | 目录结构 + MANIFEST schema | 工厂 / 同事 |
| D5 | `report.html` | 自包含 HTML | 人（审阅/归档） |
| D6 | TUI（可选） | 终端客户端 | 需要独立界面的客户 |

### 与"独立"的关系

- **内核独立**：`wish` 不依赖任何宿主、不依赖 EDA、不联网也能跑（器件数据可离线快照）。
- **宿主可换**：DSH / Codex / Claude Code / 自研 TUI，同一套 MCP 工具。
- **数据可离**：产物与工程库是纯文本，永远是用户的。

---

## 六、这份形态下，LLM 到底干什么

对齐 Codex 的形态后必须说清：我们这里 **LLM 的职责比通用 agent 小得多**。

| 环节 | 谁做 | 为什么 |
|---|---|---|
| 对话理解、追问 | LLM | 自然语言 |
| 需求 → Spec | LLM + schema 约束 | 需要常识与量化推断 |
| 选型（剪枝/兼容/帕累托） | **确定性代码** | 必须可复现、可审计 |
| 拓扑展开 → 网表 | **模板库** | 消除连线幻觉 |
| 布局布线 | **算法** | 几何问题 |
| ERC/DRC/DFM | **规则引擎** | 必须零误判 |
| 冲突解释、方案建议 | LLM | 需要权衡表达 |
| 改版意图 → changeset | LLM 出意图，代码算编辑集 | 混合 |

**一句话**：LLM 负责"听懂人话"和"解释权衡"，其余全是代码。这也是为什么它可以被任何宿主承载——它不依赖模型的记忆，只依赖工具。
