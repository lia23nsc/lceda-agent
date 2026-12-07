# 报告数据契约（`window.__WISH__` v2）

> 前后端唯一的换源点。后端负责产出这个结构，前端只读不猜。
> 变更记录：v1（B 路径 demo 数据）→ **v2 增加 A 路径实跑字段**。

## 顶层结构

```jsonc
{
  "meta":    { "schema": "wish-report/v2", "generatedAt": "ISO8601", "reproduce": "命令字符串", "source": "a-path" },
  "project": { "name": "...", "boardName": "...", "schematicName": "...", "pageName": "..." },
  "spec":    { /* 保持 v1 不变 */ },
  "select":  [ /* 保持 v1 不变 */ ],
  "bom":     { /* 保持 v1 不变 */ },
  "verify":  { /* 保持 v1，但 layers 里要能容纳 a-path 的审查结果 */ },
  "diff":    { /* 保持 v1 不变 */ },
  "artifacts": [ /* 保持 v1 形状，新增 fab 文件 */ ],

  // ===== v2 新增：A 路径实跑结果 =====
  "review": { /* 见下 */ },
  "pcb":    { /* 见下 */ },
  "shots":  [ /* 见下 */ ]
}
```

## v2 新增字段

### `review` — 对应 `eda_review` 的输出

```jsonc
{
  "verdict": "pass" | "warn" | "fail",
  "mustFix": [
    { "area": "sch|pcb|dfm", "code": "SCH_SINGLE_PIN_NET", "message": "...", "fixHint": "..." }
  ],
  "blocked": [
    { "area": "pcb", "code": "PCB_NO_OUTLINE", "message": "...", "reason": "..." }
  ],
  "schematic": {
    "components": 3,
    "nets": 3,
    "pins": 9,
    "erc": {
      "errors": 0,
      "warnings": 0,
      "issues": [ { "code": "...", "severity": "error|warning", "message": "...", "fixHint": "..." } ]
    },
    "singlePinNets": ["..."]
  },
  "pcbDrc": {
    "errors": 0,
    "warnings": 0,
    "issues": [ { "code": "...", "severity": "...", "message": "...", "fixHint": "..." } ],
    "skipped": ["板边间距（没有板框）"]
  },
  "dfm": {
    "checked": ["layerCount"],
    "skipped": ["boardThickness（缺输入数据）"],
    "issues": [ { "code": "...", "severity": "...", "message": "..." } ]
  },
  "notes": ["DRC 阈值：间距 0.15mm / ..."]
}
```

**UI 展示要求**：
- `verdict` 用状态色（pass 绿 / warn 琥珀 / fail 红）
- **`mustFix` 与 `blocked` 必须视觉分区**，这是核心设计：
  - `mustFix` = 可修的，用红/琥珀，列出 `fixHint`
  - `blocked` = 环境限制、模型修不了，用中性色（灰/蓝），醒目展示 `reason`
  - 理由：混在一起会让人（和模型）误以为"重画能解决"
- `skipped` 是"没检查"而不是"通过"，必须显式列出，不能隐藏

### `pcb` — 对应 `eda_pcb_status`

```jsonc
{
  "name": "PCB1",
  "components": 1,
  "designators": ["U1"],
  "pads": 5,
  "outlineCount": 0,
  "ratlines": 0,
  "hasOutline": false,
  "warnings": ["没有板框"]
}
```

**UI 展示要求**：`hasOutline=false` 时给明显告警（Gerber 缺外形层 → 无法下单）。

### `shots` — 原理图 / PCB 截图

```jsonc
[
  { "kind": "schematic", "path": "build/schematic.png", "bytes": 283393, "dataUri": "data:image/png;base64,..." }
]
```

**UI 展示要求**：能直接显示（`dataUri` 内联，保持零外链）。没有截图时该区块隐藏而不是显示空白框。

## 兼容性规则

1. **v1 字段一个都不能少**：旧视图（spec/select/diff）不能因 v2 改动而崩
2. **v2 字段全部可选**：缺失时对应区块隐藏，不显示"数据缺失"占位
3. 文档内 URL 数必须继续为 0（`check.mjs` 会验）
4. `meta.schema` 用 `wish-report/v2` 标识

## 快速验证

```bash
node ui/_src/build.mjs   # 内联生成 report.html
node ui/_src/check.mjs   # 必须"全部通过"
```

`check.mjs` 的渲染计数断言要更新为包含新视图的项数（见 `ui/_src/check.mjs` 里的 expected 常量）。
---

## v2.1 修订（回应前端实现中的 7 个契约问题）

### 1. `mustFix` 与各块 `issues` 的关系（已明确）

**`mustFix` 是各块 issues 的聚合视图，不是独立问题集。** 每条必须带 `ref` 指回来源：

```jsonc
{
  "area": "sch|pcb|dfm",
  "code": "DRC_CLEARANCE",
  "message": "...",
  "fixHint": "...",
  "ref": "pcb#DRC_CLEARANCE@0"   // 来源块#code@该块内序号
}
```

**UI 渲染要求**：同一个 `ref` 不要在页面上出现两次。建议：
- 分区列表里显示 `mustFix` 条目（带 `fixHint`）
- 各检查块的 issues 列表里，已被 `mustFix` 收录的条目标注「↑ 已列入可修」并弱化，不重复展开 `fixHint`

### 2. `dfm.checked` 改为带结论（已改）

```jsonc
"checked": [ { "key": "layerCount", "ok": true } ]
```

`ok=false` 表示这一项**检查了但没通过**（对应问题在 `issues` 里）。
**UI 渲染要求**：绿/红双态，不要一律显示成"已检查"。

### 3. `verdict` 与 `blocked` 的关系（已明确）

规则（后端保证，前端可断言）：

```
mustFix.length > 0                    → verdict = "fail"
mustFix 为空 且 blocked.length > 0    → verdict = "warn"
两者都空 且 notes.length > 0          → verdict = "warn"
全空                                  → verdict = "pass"
```

即：**存在 blocked ⇒ verdict 至少是 warn**，不会出现 `pass` + `PCB_NO_OUTLINE`。

### 4. `meta.source` 改为枚举（已改）

`"a-path"` | `"b-path"` | `"mixed"`。由后端按实际数据判断：
有 `review`/`pcb`/`shots` 且无 `verify.layers` → a-path；反之 b-path；都有 → mixed。

### 5. `shots` 增加尺寸字段（已改）

```jsonc
{ "kind": "schematic", "path": "...", "bytes": 283393, "width": 1200, "height": 900, "dataUri": "..." }
```

**UI 渲染要求**：`<img>` 上带 `width`/`height` 属性防布局跳动。没有 `dataUri` 的 shot **不上屏**（保持零外链）。

### 6. demo 数据同源问题（保持并存，但标注清楚）

`demo.json` 里 v1（B 路径氛围灯）与 v2（A 路径 3 器件实跑）**不是同一次运行**，这是故意的：
它要让 UI 在两种数据形态下都能渲染。但必须满足：

- `meta.source = "mixed"`
- `review.notes` 第一条写明「v1 与 v2 来自不同运行，器件数不可跨块相加」
- `check.mjs` 断言上述两条

真实报告由 `wish report` 产出，两个部分天然同源。

### 7. `check.mjs` 与 `WISH_REPORT_DATA` 的关系（已明确）

`check.mjs` **永远校验 demo.json**，与构建时用的数据源无关：

- 跑 `build.mjs`（不带变量）→ demo.json → 再跑 check：**深度等价应 PASS**
- 跑 `build.mjs`（带 `WISH_REPORT_DATA`）→ 真实数据 → 再跑 check：深度等价必然 FAIL
  这是预期行为，check 应打印「当前 report.html 不是 demo 数据构建的，请不带变量重跑 build」而不是简单报错

不需要给 check 加 `--data` 参数。真实验证用 `scripts/e2e-a-path.ts`。
