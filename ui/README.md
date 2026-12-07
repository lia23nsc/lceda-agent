# ui/report.html · 硬件设计审阅台

单文件、双击即开、零外链的静态审阅台。全部内容由内嵌的 `window.__WISH__` 渲染。

## 打开
双击 `report.html`，无需服务器、无需联网。视图用左侧导航或快捷键 `1`–`7` 切换，路由记在 `#/`。

| 路由 | 视图 | 关键区块 |
|---|---|---|
| `#/overview` | 概览 | 工程标识 / 成本（目标 vs 实际）/ 门禁总状态条 / 待处理诊断 |
| `#/spec` | Spec | 功能块、指标表（容差、`assumed` + 依据）、假设、未决问题、工艺结构成本 |
| `#/select` | 选型 | 每槽位：帕累托散点（内联 SVG）/ 三档对照 / `tradeoff` / 可折叠淘汰列表（stage+rule+detail） |
| `#/verify` | 校验 | 各层门禁、状态色、诊断（code / loc / evidence / fixHint），失败层默认展开 |
| `#/review` | 审查（A 路径） | verdict / **可修 mustFix vs 环境限制 blocked 分区** / ERC·PCB DRC·DFM（含 `skipped` + 双态 `checked`）/ PCB 板级状态 / 内联截图（带 width/height） |
| `#/diff` | 改版 | 意图、变更原子表、锁定约束（hard 醒目 + `touched`）、`untouchedAtomCount` 大字证明 |
| `#/artifacts` | 产物 | 文件表（类型/大小/SHA/校验）+ 一键复制 `meta.reproduce` |

`#/review` 只在数据里出现 `review` / `pcb` / `shots` 时才有——纯 v1 报告仍然是 6 个视图，导航不会多出空标签页。

## 审查视图的三条硬规则
1. **`mustFix` 与 `blocked` 视觉分区**：可修（红，给 `fixHint`，语义"改完重跑"）｜环境限制（蓝，给 `reason`，语义"重画无用，换环境或人工处理"）。混在一起会让人和模型误以为重画能解决。
2. **`skipped` 永远显式列出**：语义是"没检查"，不是"通过"。ERC / PCB DRC / DFM 三块各自列出，空也要说清楚。
3. **没数据就整块隐藏**：`shots` 为空时不画空框；`pcb` / `dfm` 缺失时对应面板不出现。

## 数据契约（唯一的换源点）
- 完整字段定义见 `DATA-CONTRACT-v2.md`。
- 渲染层只读 `window.__WISH__`：`meta / project / spec / select / bom / verify / diff / artifacts` + v2 的 `review / pcb / shots`。
- 换成真实后端时，只需让这个变量承载 `/api/*` 的返回（或 fetch 后赋给同一结构再重绘）。
- 代码里不写死任何业务数字、槽位、层、约束、产物；数量、状态、颜色全部由数据推导。
- 文档内 URL 数必须为 0（字体、图标、图片均内联或系统栈）。

## 重新构建与自检
```bash
node ui/_src/build.mjs   # 内联 CSS / JS / 数据 → ui/report.html
node ui/_src/check.mjs   # 外链=0、数据等价、渲染计数（3 槽位 / 6 层 / 5 约束 / 5 产物 / 2 分区 / 3 检查块 / 4 未检查 / PCB 4 读数 / 截图）
node ui/_src/e2e.mjs     # 无头 Edge + CDP：路由、折叠、复制、快捷键、数据驱动、审查视图与截图解码
```

**换数据源**（A 路径实跑报告）：
```bash
WISH_REPORT_DATA="<工程>/build/report-data.json" node ui/_src/build.mjs
```
未设置该变量时回退 `examples/report-data/demo.json`。文件读不到 / JSON 非法 / 缺 `meta`·`project` 时 build 直接报错退出，不会静默生成空报告。
`check.mjs` 始终以 `demo.json` 为基准，所以用环境变量构建后要跑自检，需先不带变量重新 build 一次。

内联的两张小截图（`shots[].dataUri`）由 `ui/_src/_gen_shots.py` 生成（需要 Pillow），只为让 demo 里的 `<img>` 有真实像素。

## 视觉约定
- 状态色语义固定：pass 绿 / warn 琥珀 / fail 红 / info 蓝，低饱和 + 高对比文本。
- 审查视图额外约定：红=可修（改完可消失）｜蓝=环境限制（改画没用）｜灰虚线=未检查（不是通过）。
- 数字与代码等宽；字体栈带中文回退；图标一律内联 SVG。
- 动效仅用于状态变化（视图进入、复制反馈），不用于装饰。