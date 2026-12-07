# 嘉立创EDA Pro CLI 实战手册

> 全部结论来自本项目在 **JLCEDA Pro 4.1.126 / HALF_OFFLINE** 下的实测，
> 不是抄文档。每条都注明了「怎么发现的」和「错了会怎样」。
> 遇到 API 行为与官方文档不符时，**以本文为准并补一条**。

---

## 0. 最重要的一条：文档未就绪时，所有 API 静默失败

官方原文：

> 避免在文档未就绪时发起读写导致**静默失败**或 `create` 挂起

表现为：`createSchematic` 返回 `null`、`createPolygon` 返回 `undefined`、
`getAll` 返回空数组——**都不抛错**，你会以为是 API 坏了。

正确写法（三者必须在**同一个 `invoke`** 内）：

```js
await eda.dmt_EditorControl.openDocument(uuid);
await eda.dmt_EditorControl.waitForDocumentReady(uuid, 20000);
// 然后才能读写
```

拆成两次 `invoke` 会丢状态：第二次调用时 `getDocumentReadyState()` 返回 `notLoaded`。
用 `setTimeout` 硬等也不可靠（时序靠猜）。

**影响范围**：原理图、PCB、符号库、封装库的所有读写。

---

## 1. 单位

| 坐标系 | 单位 | 出处 |
|---|---|---|
| 原理图 / 符号 | 0.01 inch | `sch_*`、`SYMBOL` |
| PCB / 封装 | **mil** | `pcb_*`、`FOOTPRINT` |

混用会得到 **10 倍**偏差且不报错。转换：`mm = mil × 0.0254`。

---

## 2. 命名空间大小写

文档写 `SCH_Drc` / `DMT_Project`，运行时必须用小写首段：

```js
eda.sch_Drc.check()        // ✅
eda.SCH_Drc.check()        // ✗ undefined
eda.dmt_Project.modifyXXX  // ✅
```

**规律**：文档类名 → 运行时首字母小写。

---

## 3. 图元 id 的隐藏结构

### 焊盘 id = 父元件 id + 3 位后缀

```
元件 U1 的 primitiveId:  8403296b3894c933        (16 位)
U1 的 5 个焊盘:          8403296b3894c933e14/15/16/...
```

所以**判断焊盘属于哪个元件用前缀匹配**，不能用全等：

```js
padId.indexOf(compId) === 0   // ✅
padId === compId              // ✗ 永远 false
```

### 焊盘几何要读 `getAll()`

```js
await eda.pcb_PrimitivePad.getAllByPrimitiveId(compId)
// → 只有 {primitiveId, net, padNumber}，**没有 x/y/尺寸**

await eda.pcb_PrimitivePad.getAll()
// → 有 x, y, pad: ["RECT", width, height, rotation]
```

按前者取焊盘会让所有焊盘坐标变成 0，DRC 就会把**每一对焊盘**都判成「间距 0.000mm」。

---

## 4. 网络信息的三个陷阱

### 4.1 编辑器会合并共线的多段

原理图画 7 段线，`sch_PrimitiveWire.getAll()` 可能只返回 **1 条 18 点的 polyline**，
`wire.net` 只保留第一段的值。

**后果**：靠 `wire.net` 反推网络会把不同网络串成一个，
误报 `ERC_POWER_SHORT`（整排引脚都被算进 GND）。

**解法**：网络归属用自己声明的 intent 表，图上导线只用来核对「是否真画出来」。

### 4.2 `importChanges` 不保证把网络带到 PCB

实测：原理图 3 个网络（`VBUS_5V`/`VCC_3V3`/`GND`）同步到 PCB 后，
**9 个焊盘全变成 GND**。此时 `autoRouting` 无事可做。

**解法**：同步后按「位号.引脚号 → 网络名」用 `pcb_PrimitivePad.modify(id, {net})` 直接刷：

```js
await eda.pcb_PrimitivePad.modify(padId, { net: 'VBUS_5V' });
```

### 4.3 电源符号 ≠ 网络标签

只放电源/地符号（`createNetFlag`）时，PCB 侧拿不到完整网表。
**每个网络都要有 `NetLabel`**：

```js
await eda.sch_SourcePrimitiveAttribute.addNetLabel({
  projectId, schematicName, pageName, net, x, y
});
```

---

## 5. 板框（当前版本不可用）

**结论：4.1.126 + HALF_OFFLINE 下所有板框 API 都失败。**

| 尝试 | 结果 |
|---|---|
| `pcb_MathPolygon.createPolygon(扁平/嵌套/{x,y}/L+坐标)` | 全部 `undefined` |
| `pcb_MathPolygon.createComplexPolygon(...)` | `undefined` |
| `pcb_PrimitiveLine.create(net, 11, ...)`（任意 net） | 抛 `Cannot read properties of undefined (reading 'primitiveId')` |
| `pcb_PrimitiveRegion.create('', 11, array)` | 抛 `this.complexPolygon.getSource is not a function` |
| `pcb_PrimitiveRegion.create('', 11, {getSource:()=>...})` | 抛 `t.includes is not a function` |
| `ESYS_ImportProjectBoardOutlineSource` | 只服务 Altium/Protel 导入 |

文档明确：**板框层 = 11，且必须用 `Polyline`（`Line` 不适用）**。
但 `Polyline` 要 `IPCB_Polygon` 对象，而造 `IPCB_Polygon` 的
`createPolygon` 返回 `undefined` —— 链断在第一步。

**连带影响**：`autoRouting` 报「自动布线作业启动失败（引擎拒绝或画布未就绪）」，
`startAutoRouting` 同样失败，阻塞式 `autoRouting` 不报错但也不做事（0 段走线）。

**待验证**：切 ONLINE 模式后重试（怀疑是半离线限制）。

---

## 6. 布局

### 官方 `autoLayout` 不做间距优化

3 个器件也能让焊盘直接叠在一起：U1 与 C2 中心距 47mil，
而两者焊盘半宽和 39.5 + 半高和 46.3 → 真重叠（DRC 报 0.006mm）。

**替代方案**：按元件焊盘包围盒排网格，行列留 gap（60mil ≈ 1.5mm），
元件锚点 = 单元中心 − 焊盘组相对元件的偏移。实测 DRC 0 错误。

### 元件位置修改

```js
await eda.pcb_PrimitiveComponent.modify(compId, { x, y });
// 属性支持：layer, x, y, rotation, designator, name, ...
```

---

## 7. 布线

### `pcb_PrimitiveLine.create` 需要 PCB 上已有网络/飞线

没有飞线时它抛 `Cannot read properties of undefined (reading 'primitiveId')`
——不是 API 坏了。先 `eda_pcb_sync` 灌网络，再等飞线算出来。

### 飞线结构

```js
const rl = await eda.pcb_Document.getRatlines();
// → { items: [{ primitiveId, net, startId, endId,
//               start: {x,y}, end: {x,y}, length, locked }] }
```

⚠️ 它返回**对象**不是数组，要先取 `.items`。

### 布线前先算飞线

```js
await eda.pcb_Document.startCalculatingRatline();
await new Promise(r => setTimeout(r, 1500));   // 状态变 active
const rl = await eda.pcb_Document.getRatlines();
```

### 单层 L 形布线的固有限制

按飞线逐条画 L 形能保证**电气连通**，但不同网络的走线在交叉处必然贴住
（DRC 报 `TRACE_SPACING`）。实测 3 器件 6 条飞线 → 20 处违规。

试过「按冲突评分在两条 L 路径间择优」，效果有限，因为：
- 几何快照可能过期（必须每画一段就刷新）
- 单层上没有干净路径时，选哪条都冲突

消除交叉需要**多层 + 过孔**或**迷宫布线**，是另一个量级的工程。

---

## 8. 导出

### `eda_fab` 三类文件

| API | 文件名注意 |
|---|---|
| `getGerberFile` | 返回的 `file.name` **不带 `.zip`**，但内容是 ZIP，落盘要补 |
| `getBomFile` | `fileName` **不能带扩展名**，传 `bom.xlsx` 会得到 `bom.xlsx.xlsx` |
| `getPickAndPlaceFile` | csv 实际是 **UTF-16LE + TAB**（`fffe` 魔数），不是 UTF-8 |

落盘统一用：

```js
await eda.sys_FileSystem.saveFileToFileSystem(绝对路径, file, 文件名);
```

**选哪个 PCB 很重要**：工程里可能存在多个 `PCB1`，后建的往往是空的。
选「与 Board 关联且元件最多」的那个，否则导出的是空板。

### 原理图导出 PNG

```js
// 第一个参数是 **fileName** 不是 schematicName
const f = await eda.sch_ManufactureData.getPngFile('schematic', { width: 1600 });
```

⚠️ 必须在**原理图页激活时**调用（停在 PCB 页会拿不到文件）。
⚠️ 不要用 `FileReader` 转 base64（实测抛错），直接 `saveFileToFileSystem`。

---

## 9. 创建类 API 的可靠性

| API | 状态 |
|---|---|
| `dmt_Project.createProject` | 可用，但新工程常卡在 `notLoaded`，**优先复用已就绪的工程** |
| `dmt_Board.createBoard` | 可用，但**不保证自动创建 PCB**（实测有不带 pcb 的 board） |
| `dmt_Schematic.createSchematic` | **静默返回 null**（文档未就绪或名称冲突时） |
| `dmt_Schematic.createSchematicPage` | 可用，于是图页会一路堆到 P10 |

**后果**：每次"新建画布"其实落在同一个有内容的页上，元件越叠越多。

**解法**：`fresh` 语义改成「保证拿到干净画布」——新建失败就**清空当前页**：

```js
await eda.sch_PrimitiveWire.delete(wireIds);
await eda.sch_PrimitiveComponent.delete(compIds);
```

### 原理图名称必须唯一

`createSchematic(name)` 的 `name` **不会**成为原理图名（变成 `parentBoardName`），
原理图固定叫 `Schematic1/2…`。多个工程同名一撞，所有需要 `schematicName` 的 API
报 `INTERNAL_ERROR: 原理图名称不唯一`。

创建后立刻改名：

```js
await eda.dmt_Schematic.modifySchematicName(uuid, 唯一名);
```

---

## 10. 字体边缘：模板字符串里不能有反引号

我们的调用方式是把 JS 代码塞进模板字符串传给 CLI。
**模板内部注释里出现反引号会提前终止模板**，报 `Expected ',' got ident`。

这个坑踩了三次。规矩：**`invoke` 模板内的注释一律不用反引号**，
也避免箭头函数 + 对象字面量返回的复杂写法（Node 的类型剥离器对它敏感）。

---

## 11. 一个可靠的调用骨架

```ts
const r = await invoke(sessionId, `
  // 1) 激活 + 等就绪（必须同一个 invoke）
  await eda.dmt_EditorControl.openDocument(uuid);
  const ready = await eda.dmt_EditorControl.waitForDocumentReady(uuid, 20000);
  if (!ready) return { ok: false, why: 'not-ready' };

  // 2) 读写（用 getAll，不要用被裁剪过的 ByPrimitiveId）
  const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
  const pads = (await eda.pcb_PrimitivePad.getAll().catch(() => [])) || [];

  // 3) 返回可判定的结果，不要返回 undefined 让上层猜
  return { ok: true, comps: comps.length, pads: pads.length };
`, { cliPath, timeoutMs: 120_000 });

// 4) 上层必须检查 ok 和值是否存在，不要假设成功
if (!r.ok || !r.value?.ok) { /* 明确失败 */ }
```

**核心原则**：这些 API 的失败方式是「返回 undefined / 空数组」而不是抛错，
所以**每个返回值都要显式校验**，否则会把假成功当成真成功。