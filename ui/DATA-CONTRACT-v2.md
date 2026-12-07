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