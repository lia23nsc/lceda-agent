# ui/report.html · 硬件设计审阅台

单文件、双击即开、零外链的静态审阅台。全部内容由内嵌的 `window.__WISH__` 渲染。

## 打开
双击 `report.html`，无需服务器、无需联网。视图用左侧导航或快捷键 `1`–`6` 切换，路由记在 `#/`。

| 路由 | 视图 | 关键区块 |
|---|---|---|
| `#/overview` | 概览 | 工程标识 / 成本（目标 vs 实际）/ 门禁总状态条 / 待处理诊断 |
| `#/spec` | Spec | 功能块、指标表（容差、`assumed` + 依据）、假设、未决问题、工艺结构成本 |
| `#/select` | 选型 | 每槽位：帕累托散点（内联 SVG）/ 三档对照 / `tradeoff` / 可折叠淘汰列表（stage+rule+detail） |
| `#/verify` | 校验 | 各层门禁、状态色、诊断（code / loc / evidence / fixHint），失败层默认展开 |
| `#/diff` | 改版 | 意图、变更原子表、锁定约束（hard 醒目 + `touched`）、`untouchedAtomCount` 大字证明 |
| `#/artifacts` | 产物 | 文件表（类型/大小/SHA/校验）+ 一键复制 `meta.reproduce` |

## 数据契约（唯一的换源点）
- 渲染层只读 `window.__WISH__`：`meta / project / spec / select / bom / verify / diff / artifacts`。
- 换成真实后端时，只需让这个变量承载 `/api/*` 的返回（或 fetch 后赋给同一结构再重绘）。
- 代码里不写死任何业务数字、槽位、层、约束、产物；数量、状态、颜色全部由数据推导。
- 文档内 URL 数必须为 0（字体、图标、图片均内联或系统栈）。

## 重新构建与自检
```bash
node ui/_src/build.mjs   # 内联 CSS / JS / demo.json → ui/report.html
node ui/_src/check.mjs   # 外链=0、数据等价、渲染计数（3 槽位 / 6 层 / 5 约束 / 5 产物）
node ui/_src/e2e.mjs     # 无头 Edge + CDP：路由、折叠、复制、快捷键、数据驱动
```

## 视觉约定
- 状态色语义固定：pass 绿 / warn 琥珀 / fail 红 / info 蓝，低饱和 + 高对比文本。
- 数字与代码等宽；字体栈带中文回退；图标一律内联 SVG。
- 动效仅用于状态变化（视图进入、复制反馈），不用于装饰。
