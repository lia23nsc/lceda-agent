# 08 · UI 形态与 API 契约

> 回答：能不能用 UI 代替命令行？
> **能，但定位要改：不是"把 CLI 图形化"，而是"设计报告 + 决策台"。**
> CLI 面向机器（CI、批量、脚本），UI 面向人（权衡、审阅、存档、分享）。两条腿都要。

---

## 一、判断：UI 的主流形态是"自包含报告"，不是 SPA

工程师的真实动作是：**看一眼 → 判断能不能下单 → 发给同事/存档**。

所以第一优先级不是"可点击的 Web App"，而是：

```
wish export --report   →  dist/report.html   （单文件，双击即开）
                          · 内嵌 JSON（数据）
                          · 内嵌 SVG（原理图/PCB 预览）
                          · 零依赖、离线可看、可邮件发送、可存进工程库
```

理由：

| 形态 | 优点 | 缺点 | 定位 |
|---|---|---|---|
| **自包含 HTML 报告** | 零依赖、可分享、可存档、离线 | 无交互（改权重不能重算） | ✅ **主形态** |
| 本地 Web App（`wishd` + 前端） | 可交互、可改版 | 要起服务、要管端口 | ⚠️ 可选，交互时需要 |
| EDA 内嵌面板 | 上下文最近 | BETA、依赖 GUI 会话 | ⚠️ 可选 |

**结论：默认产出静态报告；需要交互时再起 `wishd`，前端同一套代码。**

---

## 二、六个核心视图（信息架构）

按"工程师的心智顺序"排，不是按功能排。

### V1 · 许愿与 Spec 审阅
- 输入框（一句话）+ 结构化 Spec 卡片
- 每个推断值带 `assumed` 标记与 `basis`，可逐条推翻
- 缺项清单（不阻塞建模的问题 vs 阻塞的问题）
- **主操作**：确认 Spec / 补充信息

### V2 · 选型决策台（最重要的视图）
这是产品的差异化所在，必须做好：

```
┌─────────────────────────────────────────────────────────┐
│ 槽位：MCU        需求：Flash≥64K, -20°C, 预算¥8          │
├─────────────────────────────────────────────────────────┤
│  帕累托前沿（散点：X=成本, Y=裕量, 气泡=库存）             │
│   ● C12345 ¥1.12 裕量12% 库存0                          │
│        ● C8734 ¥2.40 裕量38% 库存10693  ← 当前选择       │
│              ● C67890 ¥5.60 裕量71%                     │
├─────────────────────────────────────────────────────────┤
│  三档方案： 省钱 / 均衡 / 性能                            │
│  权衡：比 C12345 贵 ¥1.28，换 Flash 翻倍 + -40°C + 有货   │
├─────────────────────────────────────────────────────────┤
│  被淘汰（13 颗）▾                                        │
│   C555  [硬约束] 温度范围不覆盖                            │
│   C777  [兼容性] 5V TTL，与 3.3V CMOS 传感器无裕量         │
└─────────────────────────────────────────────────────────┘
```

- **必须显示"为什么不是别的"**，不能只显示选中的那颗
- 每颗可展开看契约（电气/机械/工艺/供应链/热）
- **主操作**：选一档 / 改权重重算 / 手动指定

### V3 · 设计画布（原理图 + PCB 预览）
- SVG 渲染（由 IR 直接生成，不依赖 EDA）
- 图层开关（丝印/阻焊/铜箔/板框）
- 点击图元 → 高亮关联网络与诊断
- **主操作**：只看/跳转到问题处

### V4 · 校验报告（五层门禁）
```
L0 格式   ✔ 0 error 0 warning
L1 电气   ✘ 2 error            → 点击定位
L2 原理图  ✔ 交叉0 重叠0
L3 布局布线 ✘ 布通率 97.3% / DRC 0
L4 制造   ✔ 四件套齐
L5 指标   ⚠ 续航 -12% 超差
```
- 每条诊断带 `code / 位置 / 证据 / fixHint`
- **主操作**：一键定位到画布 / 导出报告

### V5 · 差异审阅（改版）
- 变更意图 + 影响的 IR 节点树
- 锁定约束清单（哪些被保护、哪些被请求解锁）
- 文本 diff（只显示受影响的 eprj3 记录）
- **主操作**：接受 / 逐项拒绝 / 回滚

### V6 · 产物导出
- MANIFEST 表格（每个文件的用途、校验结果、SHA）
- 复现命令（可复制）
- **主操作**：下载 / 打开工程 / 复制复现命令

---

## 三、API 契约（`wishd`）

前端只依赖这份契约，与内核实现解耦。

```
GET  /api/project                     → ProjectSummary
GET  /api/project/spec                → ProductSpec
GET  /api/project/design              → DesignIR (简化投影)
POST /api/select                      → SelectResult
POST /api/select/reweight             → SelectResult
POST /api/change                      → ChangePlan
POST /api/change/apply                → ApplyResult
GET  /api/verify                      → VerifyReport
GET  /api/diff/:rev                   → DiffReport
GET  /api/artifact/:name              → 二进制
GET  /api/render/sch/:sheet           → SVG
GET  /api/render/pcb                  → SVG
```

### 核心类型（前端可直接用）

```ts
type SelectResult = {
  slot: string;
  requirement: Record<string, string | number>;
  tiers: {
    省钱: PartCandidate;
    均衡: PartCandidate;
    性能: PartCandidate;
  };
  frontier: PartCandidate[];      // 帕累托前沿
  chosen?: string;                // lcsc 码
  rejected: Array<{
    lcsc: string;
    stage: 'hard' | 'compat' | 'dominated';
    rule: string;
    detail: string;
  }>;
  tradeoff: string;               // 一句话权衡，人话
};

type PartCandidate = {
  lcsc: string;
  mpn: string;
  package: string;
  partClass: 'Basic' | 'Extended';
  unitPrice: number;
  stock: number;
  margin: number;                 // 0..1 归一化裕量
  supplyRisk: number;             // 0..1
  areaMm2: number;
  powerMw: number;
  provenance: { source: string; fetchedAt: string; confidence: 'high' | 'medium' | 'low' };
};

type VerifyReport = {
  layers: Array<{
    id: 'schema' | 'erc' | 'sch' | 'pcb' | 'fab' | 'metrics';
    status: 'pass' | 'fail' | 'warn';
    summary: string;
    diagnostics: Diagnostic[];
  }>;
};

type Diagnostic = {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  loc?: { docType?: string; refdes?: string; net?: string; x?: number; y?: number; layer?: string };
  evidence?: Record<string, unknown>;
  fixHint?: string;
};

type DiffReport = {
  rev: { from: number; to: number };
  intent: string;
  changedAtoms: Array<{ docType: string; type: string; id: string; kind: 'add' | 'modify' | 'delete' }>;
  lockedConstraints: Array<{ id: string; text: string; strength: 'hard' | 'soft'; touched: boolean }>;
  untouchedAtomCount: number;     // 必须是 0 变化
  verification: VerifyReport;
};
```

### 静态报告的等价物

`report.html` 里内嵌同一份数据：

```html
<script>window.__WISH__ = { project, spec, select, verify, diff, artifacts };</script>
```

**同一套前端代码，两种运行方式**：读 `window.__WISH__`（静态）或 fetch `/api/*`（服务）。用一层薄 adapter 切换。

---

## 四、交给设计模型时，必须给什么

设计模型擅长视觉与交互，不擅长猜业务。交给它之前必须准备好四样：

| 输入 | 内容 | 谁产出 |
|---|---|---|
| **信息架构** | 六个视图各自的区块与优先级（本文 §2） | 内核侧 |
| **数据契约** | 上面的 TS 类型 + mock JSON | 内核侧 |
| **真实数据样本** | 一个完整工程的 `select/verify/diff` 输出 | 内核侧 |
| **约束** | 零依赖、单文件、离线可用、中文字体、暗色优先 | 内核侧 |

否则会得到"很漂亮但填不进数据"的稿子。

### 视觉要求（给设计模型的硬约束）

- **零外部依赖**：不引 CDN 字体/图标库（离线可用），图标用内联 SVG
- **单文件**：CSS/JS 内联，双击可开
- **数据驱动**：所有内容从 `window.__WISH__.xxx` 读取，不硬编码
- **中文优先**：数字等宽，中文字体回退链完整
- **信息密度**：工程工具不是营销页，密度要高、留白要克制
- **可读性优先于动效**：动效只用于状态变化提示

---

## 五、实现顺序

| 阶段 | 交付 | 判定 |
|---|---|---|
| U1 | `report.html` 骨架 + mock 数据渲染六个视图 | 双击可开，数据全部来自 `window.__WISH__` |
| U2 | SVG 渲染器（IR → 原理图/PCB 预览） | 与 eprj3 内容一致 |
| U3 | `wishd` + `/api/*` | 前端零改动切换数据源 |
| U4 | 交互：改权重重算、差异逐项接受 | 响应 <2s |

**U1 不依赖任何未实现的内核能力**——只要 mock 数据，就能先做出来给人看。这是"可视化先行"的正确姿势。
