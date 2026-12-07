# 嘉立创 EDA（EasyEDA）可编程数据模型梳理

> 语料来源：`easyeda/easyeda-format-skill` @ `main`（commit `3131a0f6506e8d8bb00a16d957af3d046dec97a7`），已完整下载到 `research/easyeda-format-skill-main/`（956 个条目）。
> 下文所有 `路径` 均指该仓库内相对路径。仓库内没有的结论一律标 **未确认**，不臆测。
> 版本：CHANGELOG 最新 `1.5.0 / 2026-12-04`（`CHANGELOG.md`）。

---

## 0. 结论速览（先看这 12 条）

1. **数据模型是「只追加日志 + 最终一致性」**，不是 JSON 文档树。每行是一条原子记录：`{type,id,ticket}||{载荷}|`（`SKILL.md`「行数据格式」）。
2. **一个「文档」= 一段以 `DOCHEAD` 开头的记录流**，不是一个对象。整工程 = 多段 `DOCHEAD` 串在同一个文本里，或工程目录下多个文件（`validate-source.js` 的 `UNSUPPORTED_FORMAT` 提示文本）。
3. **`.eprj3` 是 folder 清单（索引），本身不含记录**；`validate-source.js` 明确把 `.eprj3` 排除在校验范围外（`validate-source.js` CLI 帮助与 `UNSUPPORTED_FORMAT` hint）。
4. **`RULES` 不是一个 docType，`META` 也不是**。设计规则是 `RULE` / `RULE_SELECTOR` / `RULE_TEMPLATE` 三种**行**，只存在于 `PCB` 与 `SCH` 文档里；`META` 是每种文档的一条单例行（`documents/PCB.md`、`documents/SCH.md`、`t-singleton-element-id.md`）。
5. **14 个文档域** = `documents/` 下 15 个 md 里去掉 `REFERENCE`（`REFERENCE.md` 自述「本目录里的东西不是格式图元」）。而 `DOCHEAD.docType` 枚举有 **20 个值**（`schemas/t-doc-head.json`），多出的 6 个（`DOCHEAD`/`EDIT_HEAD`/`INSTANCE`/`VARIANT`/`COMPONENT_GROUP`/`COMPONENT_GROUP_DATA`）在本仓库**没有文档层页面**。
6. **单位不是全格式统一的 0.01 inch**：原理图族坐标是 **0.01 inch**，PCB / FOOTPRINT 坐标是 **mil**（`FORMATLOG.md` V3→V4 条目明确记录了这个变更；`primitives/PCB/pad.md` 字段表逐条标 mil）。同一份格式里还有「写盘 ×10 / 读盘 ÷10」的字段（`canvas.gridXSize` 等），以及原样搬运的内部单位字段（`X_NET.length`，1 单位 = 10 mil）。
7. **原理图引脚坐标不落盘**：`PIN` 行只存在于 `SYMBOL` 文档；图页上元件的引脚由符号模板**运行时派生**（`primitives/SCH_PAGE/pin.md`、`primitives/SCH_PAGE/attr.md` 的 `parentId` 对照表）。
8. **结点（junction）不落盘**，由编辑器按导线端点重合关系实时推导（`primitives/SCH_PAGE/line.md` 的 `lineGroup` 字段说明）。
9. **导线 = 组 + 线段**：`WIRE` 行是身份，`LINE` 行是几何，`lineGroup` 把线段挂到组上；网络名 `NET` 写在**成员 `ATTR`** 上（`parentId` → 组 id），不在 `WIRE` 载荷里（`primitives/SCH_PAGE/wire.md`、`primitives/SCH_PAGE/attr.md`）。
10. **器件库三元组靠「文档头 uuid + 文档内图元 id」两级指针**：`ATTR{key:"Symbol"}` 的 `value` = SYMBOL 文档的 **uuid**；`COMPONENT.partId` = 该 SYMBOL 文档里 `PART` 行的 **id**（`primitives/SCH_PAGE/attr.md`、`primitives/SCH_PAGE/part.md`、`primitives/SCH_PAGE/component.md`）。
11. **最小可打开工程的结构化下限是 5 个文档段落**（BOARD + SCH + SCH_PAGE + PCB + CONFIG），每段 `DOCHEAD` 必填 `docType/uuid/client`。**但「专业版能否真的打开」文档里没有任何验证**——见 §6 与 `03-open-questions.md`。
12. **校验器只管「格式合法」，不管「电路对不对」**：`validate.js` 是 ajv 单图元 schema 校验；`validate-source.js` 加做跨原子引用 / 成组 / 轻量几何，但仍然不查电气正确性、不查线宽是否满足设计规则、不查重叠（见 `02-validator-notes.md`）。

---

## 1. 载体：行格式、文档段落、一致性

### 1.1 一行记录的结构

```
{"type":"LINE","id":"899f254f57c290ca","ticket":36}||{"startX":600,...}|
```

- `||` 分隔**外层**（一致性框架：`type` / `id` / `ticket`）与**内层**（图元载荷）（`SKILL.md`「行数据格式」）。
- 行终止符 = **`|` + LF**，不是 CRLF。`||` 只是分界，行尾的 `|` 才是记录结束（`SKILL.md`）。
- `DOCHEAD` 行**没有 `id`**，只有 `{type,ticket}`（`SKILL.md`；`schemas/t-doc-head.json` 的 description 同样写明）。

### 1.2 `id` 有 5 种形态（决定校验策略）

| 形态 | 生成规则 | 谁在用 | 证据 |
|---|---|---|---|
| 普通 | 随机 16 位小写 hex；**面板域是 `e`+16 位共 17 字符** | 绝大多数图元 | `primitives/REFERENCE/t-element-id.md` |
| 固定单例 | 写死成类型名 | `META` / `CANVAS` / `BOARD` / `ACTIVE_LAYER` / `PREFERENCE` / `PANELIZE` / `RULE_TEMPLATE` / `D3_ATTRIBUTE` / `UNIVERSAL` / `NG_SETTING` | `t-singleton-element-id.md` |
| 键式 | JSON 数组串 `["<类型>", <键1>, <键2>…]` | `LAYER` / `LAYER_3D` / `LAYER_PHYS` / `LAYER_FILL` / `SILK_OPTS` / `NET` / `PRIMITIVE` / `POURED` / `RULE` / `RULE_SELECTOR` / `X_NET_GROUP`，以及原理图的 `DIFFERENTIAL_PAIR` / `NET_CLASS` / `EQL_NET_GRP` | `t-keyed-element-id.md` |
| 复合 | `<父图元 id>` + `<子图元局部 id>` 直接拼，无分隔符 | 封装/元件内的子图元 | `t-composite-element-id.md` |
| 局部 | 复合 id 去掉父前缀那一段 | 同上 | `t-local-element-id.md` |

⚠️ `t-element-id.md` 明确警告：**不要用「16 位 hex」当校验规则**——2.0 迁移数据有 `ie0`/`ie1`/`e3` 这类短串，单例与键式 id 也不符合。

### 1.3 文档 uuid 有 5 种形态

普通文档（16 位 hex）、常量文档（`FONT`/`CONFIG`/`BLOB` 直接写类型名）、宿主内嵌（`<宿主 uuid>_<宿主内壳 id>`）、实例（含 `_$` 与 `~`）、分组数据（`<instancePath>@<groupUuid>`）——`schemas/t-doc-head.json` 的 `uuid` 描述、`primitives/REFERENCE/t-*.md`。

### 1.4 最终一致性（同一 id 多行时谁算数）

1. 判优键 = **文档 + 归一化 id**，`type` **不参与**比较。
2. `ticket` 大者胜。
3. 平票时比 **DOCHEAD 的 `client`**，**字典序大者胜**。
   ⚠️ 老 2.0 文档写的「`client` 小者保留」**与实现相反**，不要照抄（`SKILL.md` 第 3 条、`FORMATLOG.md` 第 59 行）。

### 1.5 删除的表达

- 删一条原子：再写一行，**内层置为空字符串** `{"type":"…","id":"…","ticket":N}||`，不是抹掉历史行。
- 删一个文档：写 `{"type":"DELETE_DOC","ticket":N}||{"isDelete":true}`（可再用 `{"isDelete":false}` 撤销）。
- ⚠️ 两种载荷**不可互换**：`DELETE_DOC` 发空串会被判成「未删除」把文档复活；`META` **绝不能**发空串（消费方取 `dataObj.title` 会抛异常中止整批重放）；`INSTANCE_ATTR` 的空串才是正确载荷。
  全部来自 `SKILL.md`「删除怎么表达」。

### 1.6 `DOCHEAD` / `CANVAS`

```jsonc
{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","client":"1f0f511a4641034c","uuid":"81ace96648894616","updateTime":1777537222142,"version":"1777537222142"}|
```

- schema 必填只有 **`docType` / `uuid` / `client`**；`client` 有 `^[a-f0-9]{16}$` pattern；`updateTime`、`version`、`user`、`editVersion`、`firstTicket` 可选（`schemas/t-doc-head.json`）。
- `version` 缺省时回落为 `updateTime` 的字符串形式（同上 schema description；`SKILL.md` 字段表同样写「通常与 updateTime 相同」）。
- **`CANVAS` 只有 7 个 docType 有**：`SCH_PAGE` / `SYMBOL` / `SIMULATION` / `PCB` / `FOOTPRINT` / `PANEL` / `PANEL_LIB`。`FONT` / `BLOB` / `CONFIG` / `BOARD` / `DEVICE` / `SCH` / `SIMULATION_SCH` **没有**（`SKILL.md`「文档类型与 CANVAS 类型对应表」；与 `validate-source.js` 里 `de`（有画布集合）与 `ue`（无画布集合）两个 Set 完全一致）。
- 顺序：`DOCHEAD` →（有画布则）`CANVAS` → 其他图元，`ticket` 从 2 递增（`SKILL.md`）。
- `CANVAS` 的三种形态：SCH 族简化版（只有 `originX`/`originY`）、PCB/FOOTPRINT 完整版（`unit`/`gridXSize`/`snapXSize`/`altSnapXSize`/`gridType`/`multiGridType`/`multiGridRatio`/`highlightValue`/`layerBrightness`）、PANEL 族（材质/厚度/印刷/颜色…）。见 `SKILL.md` 三份示例。
- PCB `CANVAS.unit` **只接受小写字面量 `mm` / `mil`**，大写会导致**整条 CANVAS 被丢弃**（`primitives/PCB/canvas.md` 第 27 行的 `unit` 字段说明）。

### 1.7 `yAxisDirection`：本地文件与云格式的坐标系差异（生成时必须处理）

- 仅 **eprj3 本地文件格式**会带；`up` = 笛卡尔（Y 向上，本地文件固定用它），`down` = 屏幕坐标系（Y 向下，编辑器内部/云端常态）。**字段缺失等价于 `down`**（`primitives/REFERENCE/ty-axis-direction.md`）。
- **只有原理图族参与翻转**（`SCH` / `SCH_PAGE` / `SIMULATION_SCH` / `SIMULATION` / `SYMBOL`）；`PCB` / `FOOTPRINT` / `DEVICE` / `BLOB` **整段原样透传**（同上）。
- 逐图元翻转表（`ty-axis-direction.md`，与 `primitives/SCH_PAGE/line.md` 等字段说明一致）：
  `ATTR`/`TEXT`/`PIN`/`COMPONENT` → `y`；`CANVAS` → `originY`；`LINE` → `startY`/`endY`；`ARC` → `startY`/`referY`/`endY`；`OBJ`/`TABLE` → `startY`；`CIRCLE`/`ELLIPSE` → `centerY` + 内嵌 `text.y`；`RECT`/`MASK_REGION` → `dotY1`/`dotY2`（`RECT` 另翻 `text.y`）；`POLY` → `points` 每项的 `y`；`BEZIER` → `controls` 奇数下标；`BUSENTRY` → `pointY`；`BUS` → `busEntry` 每个接入点的 `pointY`。
- **一律不翻**：`rotation`、`isMirror`、`zIndex`、所有幅值字段（`height`/`radius`/`length`/`rowSizes`/`colSizes`/`lineHeight`…）；不带坐标的 `META`/`GROUP`/`WIRE`/`PART`/`NG_SETTING` 原样透传。
- ⚠️ 分派是 **（文档类型, 图元类型）双键**：`POLY` 在原理图域是 `points` 数组、在封装域是 `path` 路径串，只看图元名会把封装多边形也翻掉且不报错（同上）。

---

## 2. 14 个文档域逐域说明

下表的「CANVAS」列与「META 必填」列分别取自 `SKILL.md` 对应表与 `validate-source.js` 内嵌的 `schemas/index.json` 注册表（`required` 数组），并与 `primitives/<域>/meta.md` 字段表核对一致。

| # | docType | 用途（`documents/<域>.md` 领域概述） | CANVAS | META 类型 / 必填字段 | 核心图元清单 |
|---|---|---|---|---|---|
| 1 | `SCH_PAGE` | 原理图**页**：画电路、描述逻辑连接 | 简化版 | `TMSheet` / `schematic,title,source,zIndex` | META, CANVAS, LINE, WIRE, BUS, GROUP, BEZIER, TEXT, POLY, CIRCLE, ARC, RECT, PIN, OBJ, COMPONENT, ELLIPSE, TABLE, ATTR, PART, MASK_REGION, NG_SETTING（21 种） |
| 2 | `SYMBOL` | 符号页：可复用的元件图形符号（含引脚） | 简化版 | `TMSymbol` / `title,description,tags,source,docType` | 与 SCH_PAGE 同 21 种（同一套图元属性系统） |
| 3 | `PCB` | PCB 版图页：层系统 + 焊盘/过孔/铜箔/丝印 | 完整版 | `TMPcb` / `board,parent,title,source,zIndex` | 见 §4，**47 种** |
| 4 | `FOOTPRINT` | 封装页：与 PCB 共用图元 | 完整版 | `TMFootprint` / `title,description,tags,source` | **44 种** = PCB 的 47 减去 3 种规则图元（PCB 有 `RULE`/`RULE_SELECTOR`/`RULE_TEMPLATE`，FOOTPRINT 没有；`validate-source.js` 的 `Te` 明确把这三类列为 FOOTPRINT 的禁止类型） |
| 5 | `DEVICE` | 器件文档：器件级信息 + 自由属性表 | **无** | `TMDevice` / `title,source,tags,images,attributes` | META 一种 |
| 6 | `SCH` | 原理图（容器）：挂板子、挂页面；承载差分对/网络类/等长组 | **无** | `TMSchematic` / `board,title,source,zIndex` | META, RULE_TEMPLATE, RULE, RULE_SELECTOR, DIFFERENTIAL_PAIR, NET_CLASS, EQL_NET_GRP（7 种） |
| 7 | `BOARD` | 板子：把原理图与 PCB 归到一起的单位；解决多板工程 | **无** | `TMBoard` / `title,zIndex` | META 一种 |
| 8 | `CONFIG` | 工程设置：全局配置 + 默认图页 | **无** | `TMConfig` / `defaultSheet` | META, UNIVERSAL |
| 9 | `PANEL` | 面板页：面板设计（材质/厚度/印刷/表面工艺） | 面板版 | `TMPanel` / `title,zIndex` | META, POLY, STRING, DIMENSION, AUXLINE, GROUP, CANVAS |
| 10 | `PANEL_LIB` | 面板库：可复用面板组件 | 面板版 | `TMPanelLib` / `title,description,tags` | 同 PANEL 7 种 |
| 11 | `SIMULATION` | 仿真页（NGSPICE / SIMULIDE）：激励源、仿真参数 | 简化版 | `TMSimulation` / `docType,simSchematic,title,source,zIndex` | 与 SCH_PAGE 同 21 种 |
| 12 | `SIMULATION_SCH` | **仿真原理图**（仿真的原理图文档），下挂 1..n 张仿真页 | **无** | `TMSimSchematic` / `title,source,zIndex` | META, DIFFERENTIAL_PAIR, NET_CLASS, EQL_NET_GRP |
| 13 | `FONT` | 字体缓存：渲染后的文字路径，全工程共用 | **无** | `TMFont` / `width,height,path` | FONT 一种（id 是**键式**：文字内容/字体名/字号/粗细/斜体/反相扩展） |
| 14 | `BLOB` | 二进制数据：目前只存图片（文件名 + base64） | **无** | `TMBlob` / （见 `primitives/BLOB/blob.md`） | BLOB 一种（id 用**内容哈希**） |
| — | `REFERENCE` | **不是文档域**：id/uuid 形态与各域枚举的权威清单，不占任何一行数据 | — | — | **78 个** type 页 = 57 个 `E*` 枚举 + 21 个 `T*` 标识类型 |

### 2.1 三个容易搞错的点

- **`SIMULATION_SCH` 与 `SIMULATION` 的关系是反向的**：由仿真页的 META `simSchematic` 指出自己属于哪份仿真原理图，仿真原理图自身不记挂载者（`documents/SIMULATION_SCH.md`）。
- **`FOOTPRINT` 里不能有规则图元**，规则只属于 `PCB` 与 `SCH`（`validate-source.js` 的 `Te = {FOOTPRINT:["RULE","RULE_SELECTOR","RULE_TEMPLATE"]}`）。`documents/FOOTPRINT.md` 的图元表确实没有这三行，与 `documents/PCB.md` 的差异正好就是这三行。
- **`DEVICE` 是唯一带「自由键值属性表」的 META**：`attributes` 是 `{string: string}`，Value / Manufacturer 之类设计属性放这里（`primitives/DEVICE/meta.md`：「在各类文档的 META 里，只有器件带这张自由属性表」）。

---

## 3. 原理图侧：逐图元与关键字段

### 3.1 坐标与单位

- 原理图族（`SCH_PAGE` / `SYMBOL` / `SIMULATION`）所有坐标字段单位 **0.01 inch**（`primitives/SCH_PAGE/*.md` 字段表逐条标注；`grep` 统计 66 处 `（0.01 inch）`、0 处 mil）。
- 旋转角 `rotation`：0–360，**逆时针为正**。
- ⚠️ `PIN.rotation` **文件值 = 模型值 + 180**（写读两条腿都做同一个 +180，往返自洽），不能拿文件值直接当模型角度（`primitives/SCH_PAGE/pin.md`）。

### 3.2 器件实例（`COMPONENT`）

行格式类型 `TMSchComponent`（`primitives/SCH_PAGE/component.md`）：

| 字段 | 必需 | 说明 |
|---|---|---|
| `partId` | ✓（协议）/ 真机可整键缺失 | 指向**关联符号文档**里 `PART` 行的 id；真机值形如 `-1`、`TPS16417DRCR.1` |
| `x` / `y` | ✓ | 位置（0.01 inch） |
| `rotation` | ✓ | 绕位置旋转，逆时针为正 |
| `isMirror` | ✓ | 是否镜像 |
| `attrs` | ✓ | `{DeviceName,Devices,SymbolName,Symbols,FootprintName,Footprints, [key:string]:string}`，**每个键的值是 JSON 字符串** |
| `zIndex` / `groupId` / `locked` | — | |

配套 `ATTR` 行承载位号等（`primitives/SCH_PAGE/attr.md`）：
- `ATTR.parentId` → 该 `COMPONENT` 行的 `id`。
- `key:"Designator"` → 位号；`key:"Value"`/`Name`/`Device`/`Symbol`/`Footprint`/`Unique ID`/`Add into BOM`/`Convert to PCB` 等。
- `key:"Unique ID"` 是**物理器件实例标识**（形如 `gge<N>`），跨页/网表/PCB/装配变量靠它认「同一个器件」；多部件器件各 `COMPONENT` 必须共用同一个值。
- `key` 是**开放集合**，写入端不设白名单；但 `key` 为空串会被原理图一致性校验拒收（`if (!data.key) return false;`）。
- 【联动增删】`COMPONENT` 与它的 `ATTR` **同生命周期**，必须一起写（`component.md`）。

### 3.3 引脚：坐标怎么定位（关键结论）

- 符号页里 `PIN` 是一行独立图元（`type:"PIN"`，`TSchPin`），字段：`x`、`y`、`length`、`rotation`、`pinShape`（`NONE`/`CLOCK`/`INVERTED`/`INVERTED_CLOCK`）、`display`、`color`、`partId`、`locked`、`zIndex`（`primitives/SCH_PAGE/pin.md`）。
- **引脚的名称/编号/类型不在 `PIN` 行上**，在同生命周期的 `ATTR` 行（`key` 为 `Pin Name` / `Pin Number` / `Pin Type` / `NO_CONNECT`），`parentId` → 该 `PIN` 行的 `id`（`pin.md`、`attr.md`）。
- **图页（`SCH_PAGE`）上元件的引脚在盘上没有对应行**：由符号模板**运行时派生**；派生 id 形如 `ie90-7fd7c300f6d8ee1b`，由模板按 `${符号id}${item.id}` 拼出（`attr.md` 的 `parentId` 对照表第 4 行）。
- ⇒ **图页上的引脚绝对坐标 = f(符号 `PIN` 行坐标, `COMPONENT` 的 `x/y/rotation/isMirror`, `PART` 选择)**。文档**没有给出这条变换公式**（未确认，见 `03-open-questions.md` Q5）。

### 3.4 导线（`WIRE` + `LINE`）

- `WIRE` 行（`type:"WIRE"`）只有 `groupId`/`locked`/`zIndex`（`primitives/SCH_PAGE/wire.md`）。
- `LINE` 行是**线段**，不是独立图元：`startX/startY/endX/endY`（0.01 inch）+ `lineGroup`（✓，`^[0-9a-f]{16}$`）+ 样式四件套 `strokeColor`/`strokeStyle`/`fillColor`/`strokeWidth`/`fillStyle`（`primitives/SCH_PAGE/line.md`）。
- **`lineGroup` 指向不存在的组 ⇒ 该 LINE 被静默丢弃**（解码时找不到宿主直接跳过，不报错、不补建，画布上表现为「这条线凭空消失」）——`line.md` 原文。
- **组 id 就是「导线身份」**：分错组 = 改电路。复用已有导线的组 id 等于把两段并成一条网络；拆成多个 id 等于把导线截断（`line.md`）。
- 网络名：`ATTR{key:"NET", parentId:<组 id>}`，**不在 `WIRE` 载荷里**（`attr.md`「网络与连接相关的键」）。
- 【联动增删】新增 `WIRE` 必须一并写出它的 `LINE` 与 `ATTR`（`wire.md`）。

### 3.5 总线（`BUS`）

- `TBus` 与 `TWire` 结构同构：`BUS` 行 + 成员 `LINE`（`lineGroup` 指向 `BUS.id`）+ 成员 `ATTR`（`key:"NET"`，值可带区间如 `BUS[0:5]`）（`primitives/SCH_PAGE/bus.md`、`SKILL.md` 的完整示例）。
- `BUS.busEntry` 是 `{[id:string]: TSchBusEntry}`，**总线接入标识**（`bus.md` 字段表；`primitives/REFERENCE/t-sch-bus-entry.md`）。
- `SKILL.md` 给的完整 4 段示例值得直接当模板：`BUS` → 4 条 `LINE` → 1 条 `ATTR`，`ATTR.x=592.5` 落在第一段线上。

### 3.6 网络标签 / 网络端口 / 网络标志 / 全局网络

- 它们**不是独立图元类型，而是 `COMPONENT`**：`TMSymbol.docType` 的可用子集里就有 `18 NETFLAG 网络标识`、`19 NETPORT 网络端口`、`20 SHEET_SYMBOL 图纸符号`、`21 NONEELEC_SYMBOL 无电气符号`、`22 SHORT_SYMBOL 短接符`、`2 PART 元件`、`17 BLOCK_SYMBOL 复用模块`（`primitives/SYMBOL/meta.md`）。
- 网络名写在 `ATTR` 上：`key:"Name"`（网络标签/端口/标志的网络名）、`key:"Global Net Name"`（全局网络名，设了它时连到该标志/端口的导线 `NET` 必须与它一致）、`key:"_NETLABEL_"`（悬浮网络标签）（`attr.md`）。
- `~` 是**上划线标记**（低有效）：`~CS` 或 `~RST~`；只在 `Pin Name` 与网络标签/端口/标志的 `Name`/`Global Net Name` 生效；原文保留在 `value` 里（`attr.md` 的 `value` 字段）。

### 3.7 结点（junction）

- **不落盘**：编辑器按导线端点的重合关系实时推导（`primitives/SCH_PAGE/line.md` 的 `lineGroup` 说明原文：「网络的连通关系、NET 名、结点（junction）全都挂在组这一层（结点本身不落盘，是编辑器按导线端点的重合关系实时推导的）」）。
- ⇒ 生成数据时**不需要也不能**写结点行；结点数量与位置完全由几何决定。

### 3.8 文本（`TEXT`）

`TSchText`：`x`/`y`/`rotation`/`value`/`color`/`fillColor`/`fontFamily`/`fontSize`/`strikeout`/`underline`/`italic`/`fontWeight`/`align`/`zIndex`（`primitives/SCH_PAGE/text.md`，字段表见 `validate-source.js` 注册表 `required` 数组）。
- `align` 枚举 9 值：`LEFT_BOTTOM`/`CENTER_BOTTOM`/`RIGHT_BOTTOM`/`LEFT_MIDDLE`/`CENTER_MIDDLE`/`RIGHT_MIDDLE`/`LEFT_TOP`/`CENTER_TOP`/`RIGHT_TOP`（`primitives/REFERENCE/e-align.md` 经 `attr.md` 引用）。
- CHANGELOG 记录：`TEXT.value` 为空串会被**整条丢弃**且不报错（`CHANGELOG.md` 1.5.0「补全退化图元的读盘丢弃规则」）。

### 3.9 图框 / 标题栏

- **不是独立图元**，而是挂在一个「图框元件」（`COMPONENT`）上的一组 `ATTR`（`primitives/SCH_PAGE/attr.md` 的 `parentId` 对照表原文）：
  > **图纸 / 标题栏设置**（`Title Block` / `Border` / `SheetNumber` / `Revision` / `CompanyName`…）→ `parentId` = 该**图框元件**的行 `id`（`type:"COMPONENT"`）。真机上这些属性**全挂在同一个图框元件**上（`{"type":"ATTR",…,"parentId":"ie11","key":"Title Block",…}` 对 `{"type":"COMPONENT","ticket":104273,"id":"ie11","firstTicket":13}`），**不是文件级**。
- 相关 `key`：`Title Block`、`Border`、`Title Block Position`、`Width`、`Height`、`Region Start`、`X Region Count`、`Y Region Count`、`Blade Width`、`Color`；图纸变量 `@Create Date`/`@Project Name`/`@Page No`/`@Schematic Name`/`@Board Name`；标题栏文本 `CompanyName`/`DrawnBy`/`CheckedBy`/`ApprovedBy`/`Address1..4`/`SheetNumber`/`SheetTotal`/`DocumentNumber`/`Revision`/`Part Number`（`attr.md`）。
- ⇒ 想让图框显示，必须造一个 `COMPONENT` + 一组 `ATTR`，**不能只写 ATTR**。

### 3.10 图纸（`SCH_PAGE` 文档本身）与原理图（`SCH` 文档）

- `SCH_PAGE` = 一页；`SCH` = 原理图容器；`BOARD` = 板子。三级归属链条是 `SCH_PAGE.META.schematic → SCH uuid`，`SCH.META.board → BOARD uuid`（`primitives/SCH_PAGE/meta.md`、`primitives/SCH/meta.md`）。
- 多页：一个 `SCH` 下可以挂多张 `SCH_PAGE`（`documents/SCH.md`：「原理图是层次图的容器，其下再挂一张或多张原理图页」，见 `primitives/SCH/meta.md`）。
- `SOURCE` 字段统一是 `<来源条目 uuid>|<来源工程 uuid>` 两段式，**工程内自建条目为空串**（各域 `meta.md` 的 `source` 字段说明）。这是「内建 vs 从库拖入」的判别依据。

---

## 4. PCB 侧：逐图元与关键字段、单位

### 4.1 单位（必须分清三种口径）

| 字段类 | 盘上单位 | 证据 |
|---|---|---|
| `PAD.centerX/centerY`、`VIA.centerX/centerY`、`LINE.startX…endY`、`COMPONENT.x/y`、`PAD.padLen` | **mil** | `primitives/PCB/{pad,via,line,component}.md` 字段表逐条标 `（mil）` |
| `CANVAS.originX/originY/gridXSize/snapXSize` | mil，但**写盘 ×10、读盘 ÷10**（与图元坐标同口径） | `primitives/PCB/canvas.md` |
| `CANVAS.altSnapXSize/altSnapYSize` | **不做 ×10/÷10**，单位随 `unit` | 同上（明确警告口径与上面不同） |
| `X_NET.length` | **原样搬运的内部单位**：1 单位 = 10 mil = 0.01 inch = 0.254 mm | `primitives/PCB/x_net.md` |
| `propagationDelay` | **ps（皮秒）**，3.3+ 新增 | `pad.md`/`via.md`/`pad_net.md` |

⚠️ `CANVAS.unit` **只影响显示**，不改变任何数值字段的单位（`canvas.md`）。`FORMATLOG.md` 记录了 V3「全局 0.01 inch」→ V4「PCB 改 mil」的变更，这是**用户提问里「0.01 inch」这个说法的来源与它的失效边界**。

### 4.2 焊盘（`PAD`）

`TPcbPad`（`primitives/PCB/pad.md`）关键字段：

| 字段 | 必需 | 说明 |
|---|---|---|
| `num` | ✓ | 焊盘编号 |
| `centerX` / `centerY` | ✓ | mil |
| `padAngle` | ✓ | 逆时针为正 |
| `hole` | ✓ | `THoleDef` 或 **`null`（无孔）**；形状 `ROUND`/`RECT`/`SLOT`/`ROUND_RECT`（`t-hole-def.md`） |
| `plated` | ✓ | **区分 PTH / NPTH 的唯一字段**；过孔没有该字段、恒金属化 |
| `defaultPad` | ✓ | `TPadDef` 四变体之一（`ELLIPSE`/`RECT`/`OVAL`/`POLYGON`，按 `padType` 区分） |
| `specialPad` | ✓ | `[{startLayer,endLayer,pad}]`，按层给不同形状 |
| `padOffsetX/Y`、`relativeAngle` | ✓ | 孔相对焊盘的偏移与旋转 |
| `padType` | ✓ | `NORMAL` / `TEST` / `MARKER` |
| `connectMode` | ✓ | `DIVERGENCE`（热焊）/`DIRECT`/`NON_CONNECT`；`spokeSpace`/`spokeWidth`/`spokeAngle` 同理 |
| `topSolderExpansion` 等 4 个 | ✓ | `null` = 遵循规则 |
| `layerId` | ✓ | ⚠️ **封闭三选一**：顶层 / 底层 / 多层（与 `LINE`/`POLY` 的任意层号**不同**） |
| `padLen` | ✓ | 引脚长度 |
| `refs` | — | **反向**引用（哪些图元引用了本焊盘），方向与 `FILL`/`SHELL*.refs` 相反 |
| `netName` | ✓ | 网络名（在 `TPcbBase` 上） |

### 4.3 走线（track，就是 `LINE`）

`TPcbLine`（`primitives/PCB/line.md`）：`netName`、`layerId`（任意层号）、`startX/startY/endX/endY`、`width`、`zIndex`、`locked`、`groupId`、`partitionId`。
- 只能直线；圆弧用 `ARC`；要「连续一条线」的概念用 `POLY`。
- ⚠️ **退化线段会被整条丢弃**：`startX/startY` 与 `endX/endY` 相距不足约 `0.1` mil（零长度线）或 `width ≤ 0`（`line.md` 正文 + `CHANGELOG.md` 1.5.0）。

### 4.4 过孔（`VIA`）

`TPcbVia`（`primitives/PCB/via.md`）：`netName`、`ruleName`（**决定起止层**的设计规则名）、`centerX/centerY`、`holeDiameter`、`viaDiameter`、`viaType`（`NORMAL` 通孔 / `BLIND` 盲埋孔 / `SUTURE` 缝合孔）、`topSolderExpansion`/`bottomSolderExpansion`、`unusedInnerLayers`、`propagationDelay`。
- **特意没有 `layerId`**：它不属于任何单一层，层由 `ruleName` 指向的规则给出起止层。
- ⚠️ **3.0 写盘不产出 `zIndex`**（编码端没有该分支），但存量里有 2.0 遗留的带 `zIndex` 的 VIA 行，**读盘时不要假设它不存在**。

### 4.5 填充（`FILL`）与覆铜（`POUR` + `POURED`）

- `FILL`（`primitives/PCB/fill.md`）= 实心填充。**多层 `layerId=12` 的 `FILL` 就是槽孔（Slot Region）**，盘上**没有**独立 `SLOT` 图元；无焊盘定位孔同样落为多层 `FILL`（`CHANGELOG.md` 1.4.0）。
- `POUR`（`primitives/PCB/pour.md`）= **覆铜边框**（铜皮铺在哪、什么形状、属于哪个网络），字段 `path` + `netName` + `pourType` + `keepIsland` + `order` + `width`。
- `POURED`（`primitives/PCB/poured.md`）= **覆铜结果**，才是真正那块铜；id 是键式 `["POURED", <父 POUR 的 id>]`（`validate-source.js` 的 `POURED` 分支）。
- ⚠️ 要求闭合的 `POUR`/`REGION`/`TEARDROP`/`PROHIBITAREA`/`SLOT`/`FPC_STIFFENER`/`D3_*` **首尾不相接时整条丢弃**（`CHANGELOG.md` 1.5.0）。

### 4.6 板框（`BOARD` 图元）

`TPcbBoard`（`primitives/PCB/board.md`）：
- `type:"BOARD"`，id **固定单例 `"BOARD"`，一份文档里只有一条**。
- `path` 是 `TPcbComplexPolygon`：外层数组每项一条子路径，每项本身是单多边形。
- 读法 **【外轮廓 + 内洞】，且只取首个子路径**（解码器 `finish()` 执行 `path = path[0]`，后续内洞当前不会被使用）——`board.md` 原文。
- ⇒ 板框带内洞目前**不被支持**。

### 4.7 层定义（`LAYER` / `LAYER_PHYS` / `LAYER_FILL`）

- `LAYER`（`TLayerWire`，`primitives/PCB/layer.md`）：id 是键式 `["LAYER", 层号]`；载荷 `layerType`、`layerName`（需唯一）、`use`、`show`、`locked`、`activeColor`、`activateTransparency`、`inactiveColor`、`inactiveTransparency`。
- ⚠️ **不要从层号、也不要从 `LAYER` 行先后顺序推断物理堆叠**：3.0 把物理堆叠拆到 `LAYER_PHYS`，**`LAYER_PHYS.zIndex` 才是堆叠顺序**（`layer.md` 原文；2.0 的「出现顺序隐含堆叠」口径在 3.0 已不适用）。
- `ELayerCode` = 层号枚举（`1` = 顶层、`47` = 孔层…）；`ELayerType` = 层类型**字符串名**（`TOP`/`BOTTOM`/`BOT_SILK`/`TOP_SOLDER_MASK`/`BOT_PASTE_MASK`/`DRILL_DRAWING`/`HOLE`/`3D_SHELL_OUTLINE`…）。几条最容易看错的：
  - 底层信号层是 **`BOTTOM`（不带前缀）**；底层丝印/阻焊/助焊/装配才是 `BOT_` 前缀；
  - **没有 `DRILL`**（是 `DRILL_DRAWING` 与 `HOLE`）；
  - 3D 外壳三个取值**以数字开头**；
  - 旧注释里的 `GROUND`/`POWER`/`MIXED`/`JUMPER`/`DRC`/`BOARD_OUTLINE`/`MULTI_LAYER` **都不是合法取值**（`layer.md` 原文）。
- 板层能力：最多 32 个内层、30 个自定义层、31 个基板层（`documents/PCB.md` 领域概述）。

### 4.8 设计规则（`RULE` / `RULE_SELECTOR` / `RULE_TEMPLATE`）

- **不在独立的「RULES 文档」里**，而是 `PCB` 与 `SCH` 文档内的行（`documents/PCB.md` 末尾三行 `RULE_TEMPLATE`/`RULE`/`RULE_SELECTOR`；`documents/SCH.md` 同样三行，正文说「其设计规则结构与 PCB 页相同」）。
- `TRuleWire`（`primitives/PCB/rule.md`）：
  - id 键式 `["RULE", 规则类型, 规则名]`；
  - ⚠️ **`ruleType` 与 `ruleName` 写盘时从载荷里删掉**（只存在于 id），读盘时再从 id 还原 —— 载荷里看不到它们，**不是漏写**；
  - 载荷只剩 `ruleState`（`NORMAL`/`DEFAULT`）+ `ruleContext`（`TRuleContext[ERuleType]`，内容「EDA 自己决定」）。
- `TRuleSelectorWire`：决定规则作用在哪些对象上，`ruleKeyValue` 按规则类型指向 `RULE.ruleName`；id 也是键式（`t-keyed-element-id.md` 明确列出 `RULE_SELECTOR` 的「选择器标识」只进 id、不进载荷）。
- `TRuleTemplate`：id 固定单例 `RULE_TEMPLATE`。
- ⇒ **规则是「模板 + 规则 + 选择器」三件套**，且 `ruleContext` 的结构文档只说「EDA 自己决定」——**具体规则参数字段名未确认**（见 `03-open-questions.md` Q7）。

### 4.9 网络映射表（`PAD_NET` / `FOOTPRINT_NET`）

- 两者都**不是画布图元**，是映射表（`primitives/PCB/pad_net.md`、`footprint_net.md`）。
- `PAD_NET`：`componentId` + `padNum` + `padId`（焊盘在封装内的局部 id）→ `padNet`；另带 `padLen`、`propagationDelay`。
- `FOOTPRINT_NET`：`componentId` + `primitiveId`（封装内局部 id）→ `net`。
- id 是键式数组串 `["PAD_NET", 元件id, …, …]` / `["FOOTPRINT_NET", 元件id, primitiveId]`（`validate-source.js` 的 `REF_INVALID_SHAPE` 分支解析 `id[1]`/`id[2]`/`id[3]`），两个字段拼起来才是该图元的完整 id（`footprint_net.md` 原文）。
- 【联动增删】与 `COMPONENT` 同生命周期（`primitives/PCB/component.md`）。

### 4.10 其余 PCB 图元（清单）

`ARC`、`OBJ`、`EQLEN_GRP`、`POLY`（`path` + `polyType`）、`LAYER_FILL`、`REGION`（`prohibitType` + `regionType`）、`IMAGE`、`TEARDROP`、`FPC_FILL`、`SHELL`、`CREASE`、`SHELLCUT`（**已废弃**）、`SHELL_ENTITY`、`BOSS`、`STRING`、`DIMENSION`、`PANELIZE` / `PANELIZE_STAMP` / `PANELIZE_SIDE`、`COMPONENT`、`ATTR`、`X_NET` / `X_NET_GROUP`、`D3_ATTRIBUTE`、`PARTITION`、`NET`、`PRIMITIVE`、`GROUP`、`SILK_OPTS`、`PREFERENCE`、`ACTIVE_LAYER`、`CANVAS`、`META`（`documents/PCB.md` 全表）。

---

## 5. 器件库三元组：`SYMBOL` + `FOOTPRINT` + `DEVICE` 如何被引用

### 5.1 两级指针模型

```
原理图页 COMPONENT 行
 ├─ id ──────────────← ATTR.parentId（位号/Value/Device/Symbol/Footprint/Unique ID…）
 ├─ partId ──────────→ 某个 SYMBOL 文档里 PART 行的 id（"多部件"选择器）
 └─ attrs.Symbols ───→ {"uuid": <SYMBOL 文档 uuid>, "name":…, "source":…}（JSON 字符串）
    attrs.Devices ───→ {"uuid": <DEVICE 文档 uuid>, …}
    attrs.Footprints → {"uuid": <FOOTPRINT 文档 uuid>, …}
    同时 ATTR{key:"Symbol"} .value = <SYMBOL 文档 uuid>
         ATTR{key:"Device"} .value = <DEVICE 文档 uuid>
         ATTR{key:"Footprint"}.value = <FOOTPRINT 文档 uuid>
```

- **文档级指针用「文档头 uuid」**：`ATTR.key` ∈ {`Device`,`Symbol`,`Footprint`} 时 `value` **一律是对应文档的文档头 uuid**，「没有例外、也没有任何派生或编码规则，拿到值直接用它去工程库里取那份文档」（`primitives/SCH_PAGE/attr.md` 与 `primitives/PCB/attr.md` 同一段说明）。
- **图元级指针用「文档内 id」**：`COMPONENT.partId` 指向 SYMBOL 文档里 `PART` 行的 `id`（`primitives/SCH_PAGE/part.md`：「本行的外壳 id 就是 `partId`」）。
- ⚠️ `PART` 行**只存在于 `SYMBOL` 文档**，真机 `SCH` 文档里一个 `PART` 行都没有（`part.md` 原文；`validate-source.js` 也会按「同一文件里是否有 SYMBOL 文档的 PART 行」来判 `REF_DANGLING` vs `REF_UNVERIFIABLE`）。
- ⚠️ `DeviceName`/`SymbolName`/`FootprintName`/`Devices`/`Symbols`/`Footprints` 这几条是 **`{uuid,name,source}` 三元组的 JSON 串**，与 `Device`/`Symbol`/`Footprint` 三条（纯 uuid 字符串）**不是一回事**（`attr.md` 明确警告别混淆）。
- PCB 侧对称：`TMPcbComponent.attrs` 固定 `DeviceName`/`Devices`/`Footprints`（+ 可选 `Group ID`/`Channel ID`），`3D Model` = 3D 模型 uuid（对应 components 表里 doctype=16 的记录），`3D Model Transform` = 9 个逗号分隔参数的变换串（`primitives/PCB/component.md`）。
- **原理图侧必须有 `key:"Symbol"`**：`attr.md`/`primitives/PCB/attr.md` 引 `TMPcbComponent` 的 `@relation` 原文——「原理图必须有 key 为 'Symbol' 属性指向符号，value 值为符号的 uuid」。

### 5.2 「同一工程内定义」的两条路径

1. **内嵌文档**：整工程/整文件导出会把被引用的 `SYMBOL` / `FOOTPRINT` / `DEVICE` 文档**内嵌在同一份源码文本里**（`validate-source.js` 的 `REF_DANGLING` hint：「完整源码文件应内嵌所有被引用的 SYMBOL / FOOTPRINT / DEVICE 文档；缺库文档会导致器件/符号/封装绑定在重开时丢失」）。
2. **工程库条目**：`source` 字段 `<条目 uuid>|<来源工程 uuid>` 指向库内条目（各 `meta.md` 的 `source` 说明）。工程内自建条目 `source` 为空串。

⇒ **「库器件是否必须内嵌」这个问题的文档口径是：完整源码文件应当内嵌**；但只导出单张图页/单块 PCB 时不带库文档属正常（`validate-source.js` 把这种情况降级为 `info` 级 `REF_UNVERIFIABLE`）。**「必须」与否取决于你怎么交付**——见 `03-open-questions.md` Q3。

---

## 6. 最小可打开工程：必需记录清单

> ⚠️ **先声明性质**：本仓库**没有**「最小可打开工程」这一节，也没有任何「专业版打开验证」的记录。下面是**从必填字段的依赖闭包反推**出来的结构下限，每行都给了证据；**「能不能真的被专业版打开」= 未确认**（见 `03-open-questions.md` Q1/Q2）。

### 6.1 依赖闭包（谁必须指向谁）

```
BOARD 文档 ──uuid──┐
                   ├─ SCH.META.board      (✓必填, TDocUuid)
                   └─ PCB.META.board      (✓必填, TDocUuid)
SCH 文档 ──uuid────┬─ SCH_PAGE.META.schematic (✓必填, TDocUuid)
                   └─ (SIMULATION_SCH 无关)
SCH_PAGE 文档 ─uuid─ CONFIG.META.defaultSheet (✓必填，但空串合法 = 未设置)
PCB 文档 ──uuid──── (无人指向它；PCB.META.parent 为父 PCB，无父级写空串)
```

证据：`primitives/SCH/meta.md`（`board` ✓）、`primitives/SCH_PAGE/meta.md`（`schematic` ✓）、`primitives/PCB/meta.md`（`board` ✓、`parent` ✓）、`primitives/CONFIG/meta.md`（`defaultSheet` ✓，pattern `^$|^[0-9a-f]{16}$`，空串合法）、`primitives/BOARD/meta.md`（只有 `title` + `zIndex`，无父级无来源）。

### 6.2 最小清单（5 个文档段落，共 12~13 行）

| # | 文档 | 行 | 必填载荷 | 依据 |
|---|---|---|---|---|
| 1 | `BOARD` | `DOCHEAD` | `{docType:"BOARD", client:16hex, uuid:16hex, updateTime, version}` | `schemas/t-doc-head.json` |
| 2 | `BOARD` | `META`（id=`META`） | `{title, zIndex}`（`zIndex` 建议负数压底，真机出现过 `-1`） | `primitives/BOARD/meta.md`、`examples/BOARD/tm-board.md` |
| 3 | `SCH` | `DOCHEAD` | 同上，`docType:"SCH"` | — |
| 4 | `SCH` | `META`（id=`META`） | `{board:<#1 的 uuid>, title, source:"", zIndex}` | `primitives/SCH/meta.md`、`examples/SCH/tm-schematic.md` |
| 5 | `SCH_PAGE` | `DOCHEAD` | `docType:"SCH_PAGE"` | — |
| 6 | `SCH_PAGE` | `CANVAS`（id=`CANVAS`, ticket=1） | `{originX:0, originY:0}` | `SKILL.md` 简化版画布 |
| 7 | `SCH_PAGE` | `META`（id=`META`） | `{schematic:<#3 的 uuid>, title, source:"", zIndex}` | `primitives/SCH_PAGE/meta.md`、`examples/SCH_PAGE/tm-sheet.md` |
| 8 | `PCB` | `DOCHEAD` | `docType:"PCB"` | — |
| 9 | `PCB` | `CANVAS`（id=`CANVAS`, ticket=1） | 完整版 12 字段（`unit` 必须小写 `mil`/`mm`） | `SKILL.md` 完整版画布、`primitives/PCB/canvas.md` |
| 10 | `PCB` | `META`（id=`META`） | `{board:<#1 的 uuid>, parent:"", title, source:"", zIndex}` | `primitives/PCB/meta.md`、`examples/PCB/tm-pcb.md` |
| 11 | `CONFIG` | `DOCHEAD` | `docType:"CONFIG"` | — |
| 12 | `CONFIG` | `META`（id=`META`） | `{defaultSheet:"<#5 的 uuid>"}`（或 `""`） | `primitives/CONFIG/meta.md`、`examples/CONFIG/tm-config.md` |
| 13 | `CONFIG` | `UNIVERSAL`（id=`UNIVERSAL`） | 10 个必填：`allowLibRename`/`defaultNetName`/`wireMultipleNet`/`netFlagCrossLayerConnection`/`netLabelCrossPageConnection`/`busGenerateNetClass`/`relevanceDisplayRow`/`relevanceBelongSchPage`/`relevanceLocation`/`multipartCrossLayer` | `validate-source.js` 注册表 `t-universal` 的 `required`；`primitives/CONFIG/universal.md` |

> 注：上表按「逻辑文档」编号，#12/#13 属同一份 `CONFIG` 文档；`UNIVERSAL` 是否在「最小」里可省，文档**没有**说它是必需——它只是 `CONFIG` 文档的另一种图元，`validate.js` 对单行校验时要求这 10 个字段齐全。**若要生成 CONFIG 段，建议带上**，因为 `documents/CONFIG.md` 说「它与同一份文档里的 TUniversal 一起构成工程设置」。

**行数汇总**：`BOARD` 2 行 + `SCH` 2 行 + `SCH_PAGE` 3 行 + `PCB` 3 行 + `CONFIG` 2~3 行 ≈ **12~13 行**，就是「1 页空原理图 + 1 块空 PCB」的结构下限。

### 6.3 顺序约束

- 段内：`DOCHEAD` → `CANVAS`（若有）→ 其他图元，`ticket` 递增（`SKILL.md`）。
- 段间：**文档没有规定 `DOCHEAD` 段的先后顺序**。`validate-source.js` 对 `META.schematic`/`META.board`/`META.parent` 一律按 `REF_UNVERIFIABLE`（info）处理、**不按出现顺序判定**，说明跨文档引用不要求前向声明。⇒ 段序可自由，但**同一文件内的引用解析与顺序无关**。

### 6.4 要「有内容」还差什么

| 想加的东西 | 必须一起写的行 | 依据 |
|---|---|---|
| 一个器件实例 | `COMPONENT` + 它的 `ATTR`（≥`Designator`、`Symbol`）+ 该 `COMPONENT.partId` 指向的 `PART` 行，**且 PART 得在某个 SYMBOL 文档里** | `component.md`、`part.md`、`attr.md` |
| 一根导线 | `WIRE` + ≥1 条 `LINE`（`lineGroup`→WIRE.id）+ `ATTR{key:"NET", parentId:WIRE.id}` | `wire.md`、`line.md`、`SKILL.md` 示例 |
| 一条总线 | `BUS` + N 条 `LINE` + `ATTR{key:"NET", value:"BUS[0:5]"}` | `bus.md`、`SKILL.md` 示例 |
| 板框 | 一行 `BOARD`（id 固定 `"BOARD"`，`path` 复杂多边形） | `primitives/PCB/board.md` |
| 一个焊盘 | `PAD`（`hole:null` 允许）+ 若要联网则 `PAD_NET` | `pad.md`、`pad_net.md` |
| 一条走线 | `LINE`（`netName`+`layerId`+`width`） | `line.md` |
| 设计规则 | `RULE_TEMPLATE` + `RULE`（键式 id）+ `RULE_SELECTOR` | `rule.md`、`t-keyed-element-id.md` |

### 6.5 最小工程的「结构自检」能不能过

用 `validate-source.js` 跑上面这 12~13 行，预期：
- `DOCHEAD`/`META`/`CANVAS` 结构 → 通过；
- `SCH.META.board`、`SCH_PAGE.META.schematic`、`PCB.META.board` 指向**同一文件内**的 `BOARD`/`SCH` 文档 uuid → 会被 `l`（uuid 表）命中，**不报** `REF_UNVERIFIABLE`；
- ⚠️ 实测未做（本任务未安装 `node_modules`），**未确认**。

---

## 7. 证据索引（按主题）

| 主题 | 首选证据文件 |
|---|---|
| 行格式 / DOCHEAD / CANVAS / 一致性 / 删除语义 | `SKILL.md` |
| 类型名 → 文档域映射（168 条） | `types-index.md` |
| 14 个域的总览与图元清单 | `documents/{SCH_PAGE,SYMBOL,PCB,FOOTPRINT,DEVICE,SCH,BOARD,CONFIG,PANEL,PANEL_LIB,SIMULATION,SIMULATION_SCH,FONT,BLOB}.md` |
| id / uuid 形态 | `primitives/REFERENCE/{t-element-id,t-singleton-element-id,t-keyed-element-id,t-composite-element-id,t-local-element-id,t-doc-uuid,t-part-id}.md` |
| 坐标系与 Y 翻转 | `primitives/REFERENCE/ty-axis-direction.md` |
| 原理图图元字段 | `primitives/SCH_PAGE/*.md`（32 个） |
| PCB 图元字段 | `primitives/PCB/*.md`（48 个） |
| 枚举取值权威清单 | `primitives/REFERENCE/e*.md`、`schemas/e*.json` |
| 版式差异（V3 vs V4）与单位变更 | `FORMATLOG.md` |
| 变更历史（放宽必填/丢弃规则） | `CHANGELOG.md` |
| 校验器 | `validate.js`、`validate-source.js` |
