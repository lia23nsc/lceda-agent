# 两个校验器能查什么、查不出什么、怎么进 CI

> 对象：`validate.js`（单图元，ajv）与 `validate-source.js`（整文件，零依赖 CJS）。
> 两者都是 `easyeda/easyeda-format-skill` 自带；`validate-source.js` 自 `CHANGELOG.md` **1.5.0 / 2026-12-04** 起随包提供。
> 下面凡标「代码内」的结论都是从 `validate.js` / `validate-source.js` 源码里读出来的（`validate-source.js` 是压缩过的 bundle，函数名被混淆，故用行为描述 + 规则码定位）。

---

## 0. 一句话结论

| | `validate.js` | `validate-source.js` |
|---|---|---|
| 粒度 | **单条图元**（一行） | **整份记录流**（多行 / 多 `DOCHEAD` 段） |
| 本质 | ajv 编译 `schemas/*.json` 做 schema 校验 | 自研零依赖解析 + schema + 引用 + 成组 + 轻量几何 |
| 依赖 | `ajv` + `ajv-formats`（需 `npm install`） | **零依赖**（`package.json` 里没有它需要的依赖） |
| 能否查跨原子引用 | **不能** | **能**（`lineGroup→WIRE/BUS` 等） |
| 能否查电气正确性 | **不能** | **不能** |
| 能否查几何重叠/DRC | **不能** | **不能**（只有「退化图元」检查） |
| 退出码 | `0` 通过 / `1` 不通过 | `0` 通过 / `1` 有问题 / `2` 读取失败 |

`SKILL.md` 把两者定成一个**两段式强制流程**：单图元过 `validate.js` 之后，**只要输出是整份源码文件，必须再跑 `validate-source.js` 且 `"ok": true` 才可交付**（`SKILL.md`「⚠️ 写 eprj3 源码文件时，单图元通过 validate.js 不等于整份文件通过」）。

---

## 1. `validate.js`

### 1.1 用法

```bash
node validate.js [--doc <docType>] <type> '<json-data>'
node validate.js [--doc <docType>] '<外层JSON>||<内层JSON>'
```

- 第二种形式会**同时**校验外层 `{type,id,ticket}`（`OUTER_SCHEMA`）与内层载荷（`validate.js` 命令行分支）。
- 行尾的 `|` 会被剥掉（`raw.replace(/\|+$/,"")`），因为它是行分隔符不属于 JSON。
- 输出：`{valid, type, schema, errors:[{field,message,severity}]}`；`severity` 恒为 `"ERROR"`（`validateOuter`/`validateFormat` 两个分支都写死）。
- 退出码：`valid ? 0 : 1`；未知类型/未知 `--doc`/JSON 非法则先 `printUsage()` 再 `exit 1`。

### 1.2 同名图元必须消歧（最容易踩的坑）

`LINE` 在 `SCH_PAGE` 是导线（`t-sch-line`），在 `PCB` 是走线（`t-pcb-line`）——载荷字段完全不同。三种消歧方式（`SKILL.md`「类型名与文档类型前缀」、`README.md`「验证脚本」）：

1. **推荐**：用 `<DOCTYPE>_<图元名>` 前缀名 —— `PCB_LINE` / `PANEL_POLY` / `BOARD_META`。
2. `--doc PCB` + 裸名。
3. 裸名 —— 按 `SCH_PAGE > SCH > SYMBOL > PCB > 其他` 的优先级解析（`README.md` 明说），**跨文档类型时结果不是你想要的**。

代码里 `DOC_TYPE_MAP` 是「`<docType>_<图元名>`（全小写）→ schema 文件名」的**显式白名单**，`TYPE_MAP` 是「裸名 → schema」的兜底表。若 `--doc PCB` + 一个 `PCB` 下未登记的图元，会往 stderr 打一条 warning 然后回退到裸名规则继续校验（`isRegisteredPair` 分支）——**warning 不影响退出码**，容易被忽略。

### 1.3 它能查什么

- **单图元 schema 全量**：`type` / `enum` / `const` / `pattern` / `minLength` / `maxLength` / `minimum` / `maximum` / `required` / `properties` / `items` / `anyOf` / `oneOf` / `additionalProperties`（`Ajv({allErrors:true, strict:false})`）。
- **枚举取值**：如 `strokeStyle` ∈ `SOLID/SHORT_DASH/DOT/DOT_DASH/null`、`align` 9 值、`padType` 3 值（`schemas/e-*.json`）。
- **正则约束**：如 `lineGroup` `^[0-9a-f]{16}$`、`strokeColor` `^$|^#[0-9A-Fa-f]{6}$`、`client` `^[a-f0-9]{16}$`。
- **外层三元组**：整行形式下会顺带校验 `{type,id,ticket}` —— 但 `OUTER_SCHEMA` **只 `required:["type"]`**，`id` 是 `string`、**注释明说「故此处不限定格式」**（因为单例 id / 键式 id / 内容哈希都合法），`ticket` 是 `integer` + `minimum:0`。⇒ 外层这一步**几乎不设防**，别指望它拦住 id 形态错误。

### 1.4 它查不出什么

| 类别 | 说明 |
|---|---|
| **跨原子引用** | 完全不管。`lineGroup` 指向不存在的 `WIRE` 照样 `valid:true`——而真机解码会把这条 `LINE` **静默丢弃**（`primitives/SCH_PAGE/line.md`）。这正是 `validate-source.js` 存在的理由。 |
| **成组 / 生命周期** | 不检查 `COMPONENT` 有没有配 `ATTR`、`WIRE` 有没有配 `LINE`。 |
| **id 形态** | 只按 schema 的 pattern 查（多数 schema 里 id 并不在载荷里，压根不校验）。`t-element-id.md` 反复警告「不要按 16 位 hex 硬校验」，`validate.js` 也确实没做全量 id 形态校验。 |
| **文档类型合法性** | 只看 `--doc` 值在不在 `DOC_TYPES` 里；**不看你给的载荷是否真的属于该文档**（`isRegisteredPair` 只 warn）。 |
| **单位正确性** | 没有任何单位校验。把 mil 当 0.01 inch 填（差 10 倍）完全查不出来。 |
| **跨字段一致性** | 如 `RECT.dotX1==dotX2`、`ARC` 三点重合、`PAD.hole` 与 `plated` 的语义配合——都不在 schema 里，`validate.js` 不查。 |
| **必需字段的「真机缺失」** | CHANGELOG 1.5.0 承认：一批字段「解码端本就允许缺省」，schema 已放宽；但放宽是逐版本打补丁的，**同一个字段在不同小版本 schema 里可能一个要求一个不要求**。 |

### 1.5 回归自测

`README.md` 给的冒烟命令：

```bash
node validate.js FONT '{"width":50,"height":40,"path":[[2,5,"L",2,35,48,35,48,5,2,5]]}'
# 期望：{"valid": true, "errors": []}
```

---

## 2. `validate-source.js`

### 2.1 用法与输入边界

```
validate-source <file|-> [选项]

  <file>   完整源码文本文件（后缀不限：.esch2 / .epcb2 / .epan2 / .epru / .txt）
  -        从 stdin 读
选项：
  --doc <docType>     期望的文档类型（仅与文件内 DOCHEAD 比对，不参与规则分派）
  --json              输出完整 JSON
  --no-schema         跳过 JSON Schema 字段校验（只做结构 / 引用 / 成组 / 几何）
  --lenient           把「必填字段缺失」降为 warning（仅用于检查存量编辑器文件）
  --quiet             不输出 info 级问题
  --max-problems <n>  最多输出 n 条（汇总结数仍为全量）
  --fail-on-warning   有 warning 也返回退出码 1
```

（以上为 `validate-source.js` 内 `Ve` 常量里的帮助文本原文。）

**输入边界（`UNSUPPORTED_FORMAT` 的 hint 原文）**：

> 本校验器只处理 **DOCHEAD 记录流**（整工程/整文件导出，或工程目录下的 `.esch2` / `.epcb2` / `.epan2` / `.ecfg`）。**2.x 的 JSON 行格式**，以及 **`.eprj3` 这种 folder 清单（它只是索引，不含记录）** 不在校验范围内。

⇒ 这是本仓库里**唯一**一处说明「工程如何落盘」的明确表述：**`.eprj3` 是文件夹 + 清单（索引），真正的数据在同目录的 `.esch2`/`.epcb2`/`.epan2`/`.ecfg` 里；而「整工程导出」可以是把多段 `DOCHEAD` 串在同一个文本文件里。**

### 2.2 输出结构

```jsonc
{
  "ok": true,                      // error 计数为 0 才 true
  "input": {kind, bytes, records, bom, crlf, path?},
  "docs":  [{index, uuid, docType, records, atoms, deleted, startLine}],
  "summary": {error, warning, info, byCode: {"CODE": N}},
  "problems": [{severity, code, message, hint?, field?, value?, expected?,
                docIndex?, recordIndex?, fileLine?, type?, id?}]
}
```

文本模式会先打 `✔/✗ <path> bytes, records; N error, M warning, K info`，逐 `doc[i]` 打一行摘要，再逐条打问题 + `提示` + `实际`，末尾按码统计（`Ht`/`Ye` 两个格式化函数）。

### 2.3 规则清单（按规则码归类，全部来自代码内常量与分支）

#### A. 文件 / 行层（`ne` 函数与 `vt` 检测器）

| 规则码 | 级别 | 触发条件 |
|---|---|---|
| `EMPTY_INPUT` | error | 输入为空 |
| `INPUT_NOT_STRING` | error | 输入非字符串 |
| `UNSUPPORTED_FORMAT` | error | 不是记录流（脚本 / 2.x JSON 行数组 / `.eprj3` folder 清单 / 整份单 JSON） |
| `NO_RECORDS` | error | 一条记录都没解析出来 |
| `NUL_PADDING` | error | 文件末尾有 NUL 填充（写入/复制未完成，末条可能不完整） |
| `BOM_DETECTED` | info | 带 UTF-8 BOM（不影响解析，但会污染外壳首字节） |
| `CRLF_DETECTED` | info | 用 CRLF 行尾（读取端兼容，但**写出恒为 LF**） |
| `RAW_NEWLINE_OR_GLUED` | warning | 载荷里有未转义的真实换行，或漏写行尾 `\|` 把两条记录粘在一起 |

解析逻辑：按「`|` + LF」切记录，对每条再找 `||` 分内外层；允许 `|\r\n`；对粘连/多行做二次尝试（`Ce`/`xe` 两个函数）。

#### B. 文档层（`ht`）

- `DOCHEAD` 必须存在且 `docType` 合法（`ae` 集合：`SCH / SCH_PAGE / SYMBOL / SIMULATION / SIMULATION_SCH / PCB / FOOTPRINT / PANEL / PANEL_LIB / BOARD / CONFIG / DEVICE / VARIANT / COMPONENT_GROUP / COMPONENT_GROUP_DATA / INSTANCE`）。
- `--doc` 值与文件内 `DOCHEAD.docType` 比对。
- **画布带/不带**：`de` = {SCH_PAGE, SYMBOL, SIMULATION, PCB, FOOTPRINT, PANEL, PANEL_LIB} 才允许/要求 `CANVAS`；`ue` = {FONT, BLOB, CONFIG, BOARD, DEVICE, SCH, SIMULATION_SCH} 明确**不应**有。
- **单例 id 白名单**（`pe`）：`META / CANVAS / BOARD / ACTIVE_LAYER / PREFERENCE / PANELIZE / RULE_TEMPLATE / D3_ATTRIBUTE / UNIVERSAL / NG_SETTING`。
- **每个 docType 下禁止出现的图元类型**（`Te`）：**`FOOTPRINT` 不得含 `RULE` / `RULE_SELECTOR` / `RULE_TEMPLATE`**（其余域无此限制）。
- **删除墓碑**：`deleted` 的原子在后续引用/成组/几何检查中被跳过（`if (i.deleted) continue`），并在 `docs[]` 里计入 `deleted` 标记。

#### C. 字段层（`_t` → schema 校验）

有内嵌的 `schemas/index.json` 注册表（199 项，含 `name`/`file`/`docTypes`/`primitiveType`/`required`），对每条原子做：

| 规则码 | 说明 |
|---|---|
| `SCHEMA_REQUIRED` | 缺必填字段（`--lenient` 降为 warning） |
| `SCHEMA_TYPE` | 类型不对（支持 `anyOf` 形态；`boolean` 容错接受 `0/1`） |
| `SCHEMA_ENUM` | 枚举越界 |
| `SCHEMA_PATTERN` | 正则不匹配 |
| `SCHEMA_MIN` / `SCHEMA_MAX` | 数值越界 |

宽松白名单 `me`：`groupId` 允许 `0`、`parentId` 允许 `""`/`null`、`partId` 允许 `""`/`null`（即这三个字段在指定文档类型下「空值合法」）。`--no-schema` 可整段跳过。

#### D. 跨原子引用（`Lt` + `Ft`）

规则表 `Ie`（每 docType 一组 `{type, field, targets?, unset?, array?}`）：

| 文档 | 图元.字段 | 必须指向 |
|---|---|---|
| SCH_PAGE / SYMBOL / SIMULATION | `LINE.lineGroup` | `WIRE` 或 `BUS`（码 `LINE_GROUP_DANGLING`） |
| 同上 | `ATTR.parentId` | 非空（且指向存在的行） |
| 同上 | `GROUP.parentId` | `GROUP` |
| PCB | `ATTR.parentId` | `COMPONENT` |
| PCB / FOOTPRINT | `PAD.refs[]` / `TEARDROP.refs[]` / `FILL.refs[]` / `SHELL.refs[]` / `SHELLCUT.refs[]` / `SHELL_ENTITY.refs[]` | 存在的图元 |
| PANEL / PANEL_LIB | `GROUP.parentId` | `GROUP` |
| PANEL / PANEL_LIB | `DIMENSION.relationIds[]` | 存在的图元 |

另有专项分支：

| 规则码 | 检查内容 |
|---|---|
| `REF_INVALID_SHAPE` | 键式 id 形态：`PAD_NET` / `FOOTPRINT_NET` 必须是 `["<TYPE>", 元件id, …]`；`X_NET_GROUP` 必须是 `["X_NET_GROUP", 组名]` |
| `REF_DANGLING` | 引用目标不存在（含 `PAD_NET/FOOTPRINT_NET → COMPONENT`、`POURED → POUR`、`X_NET.xNetsGroup → X_NET_GROUP`、`layerId → LAYER` 行、`COMPONENT.partId → PART`） |
| `REF_WRONG_TYPE` | 目标存在但类型不符（如 `ATTR.parentId` 指向了非 `COMPONENT`） |
| `REF_UNVERIFIABLE` | **info**：目标在**另一份文档**里（`META.schematic`/`META.board`/`META.parent`/`PARTITION.fileUuid`），或本文件不含任何 `FOOTPRINT`/`SYMBOL`/`DEVICE` 库文档而无法校验 |
| `REF_DANGLING`（库文档） | `COMPONENT.attrs.{Symbols,SymbolName,Devices,Footprints}`、`ATTR{key:Symbol/Footprint/Device}.value`、`DEVICE.attrs.*`、`PART.FootprintName/Footprints`、`INSTANCE_ATTR`、`GROUP_DATA` 里出现的库文档 uuid 在本文件找不到（需 `^[0-9a-f]{16}$` 形态才当 uuid 处理） |
| `REF_DANGLING`（BLOB） | `OBJ.content`/`OBJ.path`/`POLY.fillColor`/`STRING.fillColor` 里 `blob:<hash>` 引用的 `BLOB` 行不存在 |
| `REF_UNVERIFIABLE`（复合 id） | 复合 id 的**局部段**不在本文件（但前缀存在），无法校验 |

`layerId` 检查细节：`pcb/footprint` 域里 `layerId` 既不是标准层号、又没有 `["LAYER",层号]` 行 → **warning** `REF_DANGLING`（`PRIMITIVE` 且 `layerId===0` 豁免）。

#### E. 成组 / 生命周期（`Ae`）

| 规则码 | 级别 | 规则 |
|---|---|---|
| `COMPANION_MISSING` | **warning** | `SCH_PAGE`/`SYMBOL`/`PCB`/`FOOTPRINT` 里每个 `COMPONENT` 必须有至少一条 `ATTR` 且其 `parentId` == 该 `COMPONENT.id` |

⚠️ 只查 `COMPONENT ↔ ATTR` 这一组，而且只有 **warning**。**`WIRE ↔ LINE`、`BUS ↔ LINE`、`COMPONENT ↔ PAD_NET`、`POUR ↔ POURED` 都没有「子必须存在」的反向成组检查**——只查了「子指向父」的方向（`LINE.lineGroup` 必须找到 `WIRE`/`BUS`），没查「父有没有子」。这是与 `SKILL.md` 里那句「新增 COMPONENT 时必须一并写出 ATTR 与 PAD_NET」的口径差。

#### F. 轻量几何（`Mt`）

| 规则码 | 级别 | 规则 |
|---|---|---|
| `GEOM_NEGATIVE` | error | 24 个「尺寸类」字段不得为负：`radius`/`holeRadius`/`viaRadius`/`markRadius`/`minRadius`/`maxRadius`/`cornerRadius`/`diameter`/`holeDiameter`/`viaDiameter`/`width`/`height`/`topWidth`/`bottomWidth`/`topHeight`/`bottomHeight`/`horizontalSize`/`verticalSize`/`shellHeight`/`sideHeight`/`thickness`/`stiffThickness`/`substrateHeight`/`expandWidth`/`expandHeight`/`lineHeight`/`rowSpacing`/`columnSpacing` |
| `GEOM_DEGENERATE` | error | `RECT` 的 `dotX1==dotX2 且 dotY1==dotY2`；`ARC` 的 `startX/Y`、`endX/Y`、`referX/Y` 三点完全重合 |
| `GEOM_ROTATION` | error | `PIN` / `BRACKET` / `HARNESS_CONNECTOR` 的 `rotation` 必须是 `0/90/180/270` |
| `VALUE_RANGE` | error | `TABLE.tableCell[i].{rowIndex,columnIndex,colSpan,rowSpan}` 必须是非负安全整数 |
| `GEOM_POLYGON` | **warning** | `controlDot`/`points`/`coords` 元素个数为奇数（坐标应成对） |

另外代码里带一张 Y 轴翻转函数表（`cr`，与 `primitives/REFERENCE/ty-axis-direction.md` 的逐图元表逐条对应：`CANVAS.originY`、`ATTR/TEXT/PIN/COMPONENT.y`、`LINE.startY/endY`、`ARC.*`、`POLY.points[].y`、`BEZIER.controls` 奇数下标、`BUS.busEntry[].pointY`…），用于在规范化阶段把 `up` 归一化。**它的具体触发条件与是否参与比较未逐行确认**（bundle 被压缩，函数名不可读）——列入 `03-open-questions.md`。

### 2.4 它查不出什么（这是重点）

| 类别 | 具体缺口 | 为什么 |
|---|---|---|
| **电气正确性** | 引脚有没有真的连到导线、网络是否连通、有没有短路/开路、电源脚是否接上、`NO_CONNECT` 是否被违反 | 完全不做网表推导。引脚在图页上根本不落盘（`primitives/SCH_PAGE/pin.md`），要判连通得先按符号模板派生引脚坐标再和 `LINE` 求交——校验器没有这段。 |
| **`ATTR{key:"NET"}` 与 `Global Net Name` 的一致性** | `attr.md` 说「设了全局网络名时，连到该标志/端口的导线 `NET` 必须与它一致（设计规则会校验）」——**`validate-source.js` 不执行这条**，它只在文档里被提了一句。 | 没有实现。 |
| **几何重叠 / DRC** | 两个焊盘重叠、走线穿过焊盘、丝印压焊盘、图元跑到板框外、自交多边形、间距小于规则 | 没有任何空间索引或求交。`GEOM_*` 只查「退化到零」和「负数」。 |
| **设计规则参数** | `RULE.ruleContext` 里的线宽/间距/过孔尺寸是否自洽，`ruleName` 是否被 `RULE_SELECTOR` 正确引用 | `ruleContext` 结构文档只说「EDA 自己决定」，校验器也不解析它的内部。 |
| **层堆叠一致性** | `LAYER_PHYS.zIndex` 是否唯一/连续、`LAYER` 数量与 `LAYER_PHYS` 是否一一对应 | 未实现。 |
| **单位正确性** | mil 与 0.01 inch 混用（10 倍误差）、`CANVAS.unit` 与数值口径不符 | 没有任何单位检查。 |
| **跨文件 / 工程级** | 引用另一份文档 uuid 的存在性 | 一律降级为 `info` 的 `REF_UNVERIFIABLE`——**永远不会让 `ok:false`**。`--quiet` / `includeInfo:false` 还会把它整段吞掉。 |
| **`yAxisDirection` 的正确性** | 你写了 `up` 但坐标没取反（或取反了两次） | 没有「正负号与标记是否一致」的检查。 |
| **id 唯一性** | 同一文档里两条原子用同一个 id | `typesById` 是 `id → Set<type>`，**允许多 type 共存**；`t-element-id.md` 也说明判优键不含 `type`。是否另有重复 id 报错**未确认**。 |
| **单例重复** | 一份文档里写了两条 `META`（id 都是 `META`） | 没有「单例只能一条」的报错——按最终一致性它会被判优合并。 |
| **业务语义** | 位号重复、BOM 数量、`Unique ID` 多部件一致性、复用块 `Group ID`/`Channel ID` 正确性 | 全部未实现。 |

> 一句话：**它是一台「格式与结构」的 lint，不是 DRC，也不是网表检查器。** 生成式 Agent 最需要的「这条导线真的把 U1.3 和 R2.1 连上了吗」必须自己在外部算。

### 2.5 退出码与 CI 语义

- `0`：`ok === true`（error 计数为 0）。
- `1`：有 error；或加了 `--fail-on-warning` 且有 warning。
- `2`：**读取失败**（`--json` 也照样 2）。

注意 `summary.warning` 与 `summary.info` **都不影响默认退出码**。想严格门禁就加 `--fail-on-warning`，但要知道 `COMPANION_MISSING`、`GEOM_POLYGON`、`REF_DANGLING(layerId)` 都是 warning 级 —— 开了它会把这些也变成失败。

---

## 3. 在 CI 里怎么调

### 3.1 最小流水线（本地等价）

```bash
set -euo pipefail
SKILL=./easyeda-format-skill           # 仓库所在目录
cd "$SKILL" && npm ci && cd -          # validate.js 需要 ajv / ajv-formats

# 1) 单图元：逐条校验你生成的每一行（用前缀名消歧）
node "$SKILL/validate.js" SCH_PAGE_WIRE '{"groupId":"","locked":false,"zIndex":1}'
node "$SKILL/validate.js" PCB_LINE '{"netName":"+5V","layerId":1,"startX":0,"startY":0,"endX":100,"endY":0,"width":10,"locked":false,"zIndex":-1,"groupId":""}'

# 2) 整文件：结构 + 引用 + 成组 + 几何
node "$SKILL/validate-source.js" build/project.esch2 --json --fail-on-warning
```

### 3.2 GitHub Actions

```yaml
name: easyeda-format-check

on: [push, pull_request]

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - name: Install validator deps
        working-directory: easyeda-format-skill
        run: npm ci

      # 整文件门禁：error 或 warning 任一即失败
      - name: Validate eprj3 record streams
        run: |
          set -e
          shopt -s globstar nullglob
          files=(gen/**/*.esch2 gen/**/*.epcb2 gen/**/*.epan2 gen/**/*.ecfg)
          if [ ${#files[@]} -eq 0 ]; then echo "no record stream files"; exit 1; fi
          fail=0
          for f in "${files[@]}"; do
            echo "::group::$f"
            node easyeda-format-skill/validate-source.js "$f" --fail-on-warning --max-problems 200 || fail=1
            echo "::endgroup::"
          done
          exit $fail
```

### 3.3 机器可读门禁（推荐）

`--json` 输出里 `ok` 是唯一权威位；`summary.byCode` 适合做「只允许哪些码存在」的白名单门禁：

```bash
node validate-source.js gen/main.esch2 --json --no-schema \
  | jq -e '.ok and ([.summary.byCode | keys[] | select(startswith("REF_") and . != "REF_UNVERIFIABLE")] | length == 0)'
```

（`jq` 只在这里做断言，`validate-source.js` 本身零依赖。）

### 3.4 门禁组合建议

| 阶段 | 命令 | 目的 |
|---|---|---|
| 生成时（每行） | `validate.js <DOCTYPE>_<TYPE> '<payload>'` | 拦住字段拼错、枚举越界、漏必填 |
| 提交前（整份） | `validate-source.js <file> --json` | 拦住悬空引用、缺 `ATTR` 陪伴、退化图形、错层号 |
| 合并前（严格） | `validate-source.js <file> --fail-on-warning` | 连 warning 一起挡 |
| 存量文件体检 | `validate-source.js <file> --lenient --quiet` | 只想看结构性错误，不想被历史数据的缺字段刷屏 |
| 只要结构不要 schema | `validate-source.js <file> --no-schema` | 你自己有更强的前置 schema 校验时 |

---

## 4. 两个校验器都覆盖不到、必须自己补的那一层

如果这个 Agent 要真正「设计电路」而不是「拼格式」，至少还得自己实现：

1. **符号引脚派生**：`PIN.x/y/length/rotation` + `COMPONENT.x/y/rotation/isMirror` + `PART` → 图页上的绝对引脚坐标。文档给了翻转表（`ty-axis-direction.md`）但**没给这条变换公式**。
2. **连通性推导**：导线端点重合 → 结点；`WIRE` 网络名 → 网表；`COMPONENT.partId` + 符号引脚名 → 器件-网络映射。这是 `primitives/SCH_PAGE/line.md` 描述的编辑器行为，**文档没给算法**。
3. **PCB 侧网表对齐**：`PAD_NET.padNet` 是否等于原理图推出来的网络名；`COMPONENT.attrs.Unique ID` 是否与原理图一致（`attr.md`：靠它认「同一个器件」）。
4. **DRC**：间距/线宽/过孔环宽/钻孔到铜/板边距——`RULE.ruleContext` 的参数字段名文档未列全，**需要先逆向实际工程样本**。
