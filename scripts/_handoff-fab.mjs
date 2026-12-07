import { readFileSync, writeFileSync } from 'node:fs';

const p = 'HANDOFF.md';
let s = readFileSync(p, 'utf-8');

// ---- 1) 最近改动：顶部插一行（倒序，最新在最上）----
const logAnchor = '| 时间 | 改动 |\n|---|---|';
const newRow =
  '| 2026-12-07(5) | **fab 导出打通**：新增 `src/tools/eda-fab.ts` + `eda_fab` 工具（工具总数 20）。全走官方 `pcb_ManufactureData`：Gerber / BOM / PickAndPlace / 网表。实测导出 `gerber.zip`（9 个标准层文件，含板框 `.GKO`）、`bom.xlsx`（有效 ZIP）、`pick-and-place.csv`（UTF-16LE + TAB）。关键坑：BOM 的 fileName **不能带扩展名**（传 `bom.xlsx` 得 `bom.xlsx.xlsx`）、Gerber 返回的 name **不带 .zip** 但内容是 ZIP。同时加了诚实性检查：报告 PCB 元件数与板框状态，识别「导出成功但空板」。 |';

if (!s.includes(logAnchor)) { console.error('日志表锚点未找到'); process.exit(1); }
s = s.replace(logAnchor, `${logAnchor}\n${newRow}`);

// ---- 2) 当前状态 ----
s = s.replace(
  /## 二、当前状态（一句话）[\s\S]*?\n---/,
  `## 二、当前状态（一句话）

**A 路径全链路可用，制造文件已能导出**：一句话需求 → 模型自主搜器件/放置/连线/自查 →
工程落盘 → 官方校验器通过 → Gerber/BOM/坐标可下单。
原理图设计规则已定稿；PCB 布局尚未实现（PCB 文档已随板自动创建，但上面还没有元件和板框）。
代码已入 GitHub 私有仓库，闭源开发中。

---`
);

// ---- 3) 工具表：加 eda_fab ----
s = s.replace(
  '| `eda_inspect()` / `eda_snapshot(path?)` | 回读核对 / 导出 PNG 目视检查 |',
  `| `eda_inspect()` / `eda_snapshot(path?)` | 回读核对 / 导出 PNG 目视检查 |
| `eda_fab(formats?, outDir?)` | **导出制造文件**：Gerber / BOM / PickAndPlace / 网表 |`
);

// ---- 4) 坑表：追加 fab 相关 ----
const pitAnchor =
  '| 多个 `waitForReady` 串起来超 60s | `invoke` 默认预算 60s，多步组合会 `REQUEST_TIMEOUT`（服务端可能仍在跑） | 显式传 `--timeout 100000`，或拆成多次 invoke |';
const pitRows = [
  '| BOM 文件名变成 `bom.xlsx.xlsx` | `getBomFile` 的 fileName **会自动加扩展名**，传 `bom.xlsx` 就重复了 | 传不带扩展名的 `bom` |',
  '| Gerber 文件没有 `.zip` 后缀但打不开 | `getGerberFile` 返回的 `file.name` 就是传入的 name（不带扩展名），内容是 ZIP | 落盘前补 `.zip`（见 `eda-fab.ts`） |',
  '| PnP 的 csv 读出来是乱码 | `getPickAndPlaceFile(...,\'csv\')` 实际是 **UTF-16LE + TAB 分隔**（`fffe` BOM 魔数），无标准扩展语义 | 按魔数判定编码，不要当 UTF-8 解析 |',
  '| 制造文件导出成功但没法下单 | 空 PCB 也能导出（Gerber 只有板框/钻孔） | `eda_fab` 报告 `pcbContent.components` 与 `hasOutline`，为 0/false 时给警告 |',
];
if (!s.includes(pitAnchor)) { console.error('坑表锚点未找到'); process.exit(1); }
s = s.replace(pitAnchor, [pitAnchor, ...pitRows].join('\n'));

// ---- 5) 下一步：fab 已完成，重排 ----
s = s.replace(
  /## 九、下一步（优先级顺序）[\s\S]*?\n---/,
  `## 九、下一步（优先级顺序）

1. **PCB 布局**（当前最高优先）：PCB 文档已随板自动创建，但上面**还没有元件和板框**。
   需要：原理图 → PCB 的元件同步（`Convert to PCB` / Update PCB）、板框绘制、布局。
   完成后 `eda_fab` 才能导出可下单的 Gerber。
2. **增量改版接入 A 路径**：现在 \`wish_change\` 还是 B 路径文件级 diff。
3. **DRC 明细**：\`sch_SourceDrc\` 是 alpha 未实装，只有 boolean。
4. **仿真 / 指标复验**：\`wish_verify\` 的 metrics 层仍 skip。

---`
);

writeFileSync(p, s, 'utf-8');
console.log('HANDOFF 已更新：最近改动 + 当前状态 + 工具表 + 4 条 fab 坑 + 下一步');