# 无法从文档确认的问题（open questions）

> 判定口径：**只要本仓库（`easyeda/easyeda-format-skill` @ `3131a0f`) 的 `SKILL.md` / `documents/` / `primitives/` / `schemas/` / `examples/` / `validate*.js` / `FORMATLOG.md` / `CHANGELOG.md` 里没有明确写出，就进这张表**，不靠推测填空。
> 每条给：**问题** → **文档里唯一相关的那句话** → **为什么还是不确定** → **怎么验证（可执行）**。
> 优先级：P0 = 不解决就没法生成「能被打开的工程」；P1 = 影响生成质量；P2 = 影响工具链细节。

---

## P0：决定「能不能打开」的三件事

### Q1. `.eprj3` 工程到底怎么被专业版导入/打开？

- **文档唯一相关表述**（`validate-source.js` 的 `UNSUPPORTED_FORMAT` hint 原文）：
  > 本校验器只处理 DOCHEAD 记录流（整工程/整文件导出，或工程目录下的 `.esch2` / `.epcb2` / `.epan2` / `.ecfg`）。2.x 的 JSON 行格式，以及 **`.eprj3` 这种 folder 清单（它只是索引，不含记录）** 不在校验范围内。
- 另在 `primitives/REFERENCE/ty-axis-direction.md` 反复出现「**eprj3 本地文件格式**」「eprj3 文件夹工程是唯一面向外部可读的载体（插件、JS API、库源体系都按 Y 向上理解坐标）」。
- **为什么不确定**：
  1. 仓库**没有**任何「工程目录结构」章节：`.eprj3` 是文件还是目录？清单里有哪些键？`.esch2` 等文件与 `DOCHEAD.uuid` 如何对应（文件名 = uuid？还是清单里登记？）——**全无**。
  2. 「整工程导出为单个文本文件（多段 DOCHEAD）」与「工程目录下多个 `.esch2`」**两种形态都存在**（前者由 `SKILL.md` 与 `validate-source.js` 的「整文件」措辞支持，后者由上述 hint 支持），但**没有一份文档说明各自的用途与优先级**。
  3. 「导入」这个动作在仓库里**一次都没出现**（`grep 导入` 只命中 Altium 导入与面板 2.0 压缩串两处，与工程导入无关）。
- **怎么验证**：
  1. 用专业版新建一个空工程（1 页原理图 + 1 块 PCB），保存为本地工程，**直接看盘上产生什么**：目录/文件清单、`.eprj3` 内容、每个 `.esch2`/`.epcb2` 的首行 `DOCHEAD`。
  2. 把生成器产出的文件按同样布局放进去，冷启动专业版，看是否出现在工程树里。
  3. 反向验证：在专业版里改一个焊盘 → 保存 → `diff` 出增量行，确认我们的写法与真实写盘一致（尤其 `ticket` 与 `yAxisDirection`）。
  4. 若拿到插件/JS API 运行环境，直接用 `eda.*` 读回坐标，验证 Y 轴方向（`ty-axis-direction.md` 说「插件/JS API 按 Y 向上理解坐标」）。

### Q2. 是否必须打包成 `epro2`（zip）？

- **文档相关表述**：**零**。全仓库对 `epro2` / `.epro` / 压缩包 / 打包 的提及只有 README 里「如果已下载本仓库（如 zip 包）」这一句，指的是本 skill 仓库自身的下载方式，与工程格式无关。
- **为什么不确定**：用户提到的另一仓库 `easyeda/easyeda-pro-file-format` 描述 epro2/eprj3 —— 但**本仓库从不引用它**，也没有任何「容器格式 / 清单格式 / 归档」的描述。本仓库只描述**记录流**。
- **怎么验证**：
  1. 拉 `easyeda/easyeda-pro-file-format` 的 README/文档，看 epro2 是不是 zip 容器、里面装 `.esch2` 等；
  2. 用专业版「导出工程」看产出扩展名；
  3. 实测：把一个只有 `.esch2` 的目录丢给专业版 vs 打 zip，比较行为。
- ⚠️ **在确认前，生成器应当把输出做成「可拼装」的**：既能落成单个多段文本文件（`validate-source.js` 直接可校验），也能拆成一份文件一个文档（按 `.esch2`/`.epcb2`/`.ecfg`/`.epan2` 命名）。两种都留着，别锁死。

### Q3. 库器件（SYMBOL / FOOTPRINT / DEVICE）是否必须内嵌进工程？

- **文档两侧的口径**：
  - 强口径（`validate-source.js` 的 `REF_DANGLING` hint，error 级）：「**完整源码文件应内嵌所有被引用的 SYMBOL / FOOTPRINT / DEVICE 文档；缺库文档会导致器件/符号/封装绑定在重开时丢失。**」
  - 弱口径（同一文件的 `REF_UNVERIFIABLE` hint，info 级）：「整工程 / 整文件导出会内嵌被引用的库文档；**只导出单张图页或单块 PCB 时不会带，属正常**。」
- **为什么不确定**：「必须」是**交付完整性的要求**还是**专业版打开的必要条件**，文档没说。也没说「不内嵌时专业版会不会去个人库/系统库按 uuid 找回来」——`source` 字段（`<条目 uuid>|<来源工程 uuid>`）暗示有「库标识」机制，但**库本身怎么寻址**没写。
- **怎么验证**：
  1. 造一个 `COMPONENT`，`attrs.Symbols.uuid` 指向一个不存在的 SYMBOL 文档，看专业版打开后器件是否「丢失绑定 / 变成空框」；
  2. 再试把 `source` 填成真实库工程 uuid，看能否从库里回查；
  3. 结论落到 `SKILL.md` 的「完整源码文件」到底指什么。

---

## P0/P1：取值策略类

### Q4. `ticket` 与 `client` 到底该取什么值？

- **文档已知**（`SKILL.md`）：
  - `ticket` 是「逻辑时钟（递增整数）」，`DOCHEAD` 行的 `ticket` **由写入方决定**；
  - 生成顺序里「CANVAS 固定 `ticket:1`」「其他图元 `ticket` 从 2 开始递增」；
  - 平票时 `client` 字典序大者胜；
  - `client` / `uuid` 都是 16 位小写十六进制。
- **为什么不确定**：
  1. **没有全局起点**。示例里 `ticket` 是 29 / 33 / 39 / 40 / 104273 / 134 这种真实工程遗留值——说明 `ticket` 是**每文档独立、跨会话延续**的计数器。生成器从 1 开始会不会与既有文件的 `ticket` 撞车？撞车后靠 `client` 判优，而我们的 `client` 是随机生成的——**随机 client 完全可能输给真实客户端**，导致新写入的行被忽略。
  2. **`client` 是否被服务端/编辑器校验为「已注册客户端」**，文档没说；也没说一台机器上多个工具用同一个 `client` 会不会互相覆盖。
  3. **`DOCHEAD` 的 `ticket` 与文档头里 `DOCHEAD.ticket` 字段**（`schemas/t-doc-head.json` 有 `ticket` 属性）什么关系？schema 描述说「与文档头所在行的外层 ticket 同源」，但没说必须相等。
- **怎么验证**：
  1. 在真实工程上做「同 id 两行、`ticket` 一大一小、`client` 大小各一」的四组对照，观察专业版显示哪一行 → 直接验证判优规则；
  2. 观察专业版自己的写盘：`client` 是否恒定（同一安装）？是否随会话变？
  3. **保守策略**：`client` 用一个**固定的高字典序**值（如 `ffffffffffffffff`）+ `ticket` 从「文件内最大 ticket + 1」起算，这样既不会输判优，也不会覆盖历史。**但这是推断，不是文档规定**。

### Q5. 图页上元件的引脚绝对坐标怎么算？

- **文档已知**：`PIN` 行有 `x`/`y`/`length`/`rotation`/`pinShape`（`0.01 inch`，逆时针为正）；`PIN.rotation` **文件值 = 模型值 + 180**；图页上引脚**不落盘**，由符号模板运行时派生，派生 id = `${符号id}${item.id}`（`primitives/SCH_PAGE/pin.md`、`primitives/SCH_PAGE/attr.md`）。
- **为什么不确定**：**变换公式没给**。`PIN` 的 `x/y` 是引脚**起点（连接点）**还是**终点（本体侧）**？`length` 往哪个方向延伸？`COMPONENT.isMirror` 先镜像还是先旋转？`PART` 切换是否平移？`yAxisDirection` 的翻转在派生之后还是之前？——全部未写。
- **怎么验证**：
  1. 建一个 2 脚符号（`PIN` 在 `(0,0)`，`length:100`，`rotation:0`；另一脚 `rotation:180`），放到图页不同 `rotation`/`isMirror`，用专业版读回引脚坐标；
  2. 或者在专业版里画导线正好吸附到引脚，看导线的 `LINE` 端点坐标 —— 那就是引脚连接点的真实坐标（这是最省事的黑盒测法）。
- ⚠️ 这条不解决，「电气连接」只能靠**几何碰运气**——而 `primitives/SCH_PAGE/line.md` 说明连通性完全由几何决定。

### Q6. 结点（junction）的推导算法与容差？

- **文档已知**：结点不落盘，编辑器按「导线端点的重合关系」实时推导（`primitives/SCH_PAGE/line.md`）。
- **为什么不确定**：**「重合」的判定容差没写**（精确相等？±1 单位？网格吸附？）；**三线交汇 vs 两线过路**是否都算结点；**跨组**（两条不同 `WIRE` 的端点相接）算不算连通；**导线端点落在另一条导线中段**（T 型）算不算——全部未写。
- **怎么验证**：专业版里构造 T 型 / 十字 / 端点-端点 / 端点-中段四种接法，看是否生成结点、导出后 `LINE` 坐标是否有微小对齐（吸附值）。这是网格单位的最好实测手段。

### Q7. `RULE.ruleContext` 的结构？

- **文档已知**：`TRuleWire.ruleContext: TRuleContext[ERuleType]`，说明是「规则内容：EDA 自己决定」（`primitives/PCB/rule.md`）；`ruleType`/`ruleName` 只在 id 里、不在载荷里。
- **为什么不确定**：**每种 `ERuleType` 对应的参数字段名一个都没列**。`schemas/t-rule-context.json` 存在，但要看它的 `oneOf` 分支才能知道（本任务未逐条展开）；而设计规则是 DRC 的唯一真值来源。
- **怎么验证**：在专业版里改一遍「线宽 / 安全间距 / 过孔尺寸 / 阻焊扩展」，保存后 `diff` 出 `RULE` 行，把 `ruleContext` 的结构抄下来；再与 `schemas/t-rule-context.json` 对齐。

### Q8. `padLen` / `gridXSize` 的「写盘 ×10」到底怎么理解？

- **文档互斥的两处**：
  - `primitives/PCB/pad.md`：`padLen` —— 「引脚长度：**单位 mil**（写盘 ×10，编码为 `toFix(pad.padLen * 10, 4)`）」。
  - `primitives/PCB/canvas.md`：`gridXSize` —— 「**mil**；写盘 ×10、读盘 ÷10，与本图元坐标同口径」；`originX` —— 「单位 **mil**（= 内部值 ×10…）」。
  - 而 `primitives/PCB/x_net.md` 的 `length` 明确说「原样搬运，盘上是**内部单位**（1 单位 = 10 mil = 0.01 inch = 0.254 mm）… 盘上 `1000` = 10000 mil」。
- **为什么不确定**：如果「盘上值 × 内部单位 = 显示 mil」且内部单位是 0.1 mil，那 `gridXSize` 的「写盘 ×10」意思是盘值 = mil×10 = 内部单位值（一致）；但 `padLen` 的「单位 mil（写盘 ×10）」就自相矛盾——要么它其实也是内部单位口径，要么这句括号是误写。**文档没有给出统一的单位换算表**，只在个别字段上零星说明。
- **怎么验证**：找一份真实 `.epcb2`，取一个已知尺寸的封装（如 0603 焊盘 0.8×0.9 mm），反算盘上数值与 mm/mil 的比值。这是**最快**的一条实测。

---

## P1：结构性未确认

### Q9. 「1 页原理图 + 1 块 PCB」的最小工程，真的只需要那 5 段吗？

- **已知（推导链，见 `01-format-object-model.md` §6）**：`SCH.META.board` ✓、`SCH_PAGE.META.schematic` ✓、`PCB.META.board` ✓、`PCB.META.parent` ✓、`CONFIG.META.defaultSheet` ✓、`BOARD.META.{title,zIndex}` ✓ → 依赖闭包落到 5 个文档。
- **为什么不确定**：
  1. 这些是**字段必填**，不等于**打开所必需**。文档从未说「一个工程必须有 BOARD 文档」或「必须有 CONFIG 文档」。
  2. `TMBoard` 说「一个工程可以包含多个 BOARD 文档，每个 BOARD 对应一个 PCB 页面」（`documents/BOARD.md`）——那 0 个 BOARD 呢？
  3. `CONFIG.META.defaultSheet` 空串合法，`UNIVERSAL` 是否必需未写。
  4. 板框（`BOARD` 图元）是否必需未写：`validate-source.js` 不要求 PCB 文档含 `BOARD` 行。
  5. `PCB.META.parent` 无父级写空串——但**单板工程是否要一个 `PARTITION`/`BOARD` 层级**，未写。
- **怎么验证**：用专业版「新建工程 → 删到最少 → 逐项删再打开」的减法实验；每次删除后看是否报错、是否静默补建（专业版很可能会自动补 `META`/`CANVAS`）。
- ⚠️ **当前可交付的保守版本**：就按 §6 的 12~13 行生成，**不要省略 `CONFIG` 段与 `UNIVERSAL` 行**（多写不亏，少写可能打不开）。

### Q10. 2.0（V3）与 3.0（V4）要不要兼容？

- **已知**：`FORMATLOG.md` 逐条列了 V3→V4 差异（DOCHEAD 加 `updateTime`/`version`、CANVAS 固定 `id:"CANVAS"`+`ticket:1`、PCB 坐标改 mil、新增 `yAxisDirection`、新增 `EDIT_HEAD`、平票方向修正）；`ATTR.version:'2.0'` 字段用来「表示来自 2.0 版本」；`t-element-id.md` 说 2.0 迁移数据 id 是 `ie0`/`e1` 这种短串。
- **为什么不确定**：**没有版本协商机制**。文档没说「专业版读到没有 `updateTime` 的 DOCHEAD 会怎样」，也没说是否需要升版迁移步骤。
- **怎么验证**：拿一个老工程（若无则手工删掉 `updateTime`/`version`）打开，看是否自动补写。

### Q11. `EDIT_HEAD` / `firstTicket` / `editVersion` 是否必需？

- **已知**：`DOCHEAD` 的 docType 枚举含 `EDIT_HEAD`；`schemas/t-doc-head.json` 有 `firstTicket`、`editVersion`、`user` 三个可选字段，`EDIT_HEAD` 结构为 `{uuid,username,nickname,updateTime}`（`FORMATLOG.md` 第 63-64 行）；`firstTicket` 真机出现在 `COMPONENT` 行上（`attr.md` 的 `parentId` 对照表举了 `{"type":"COMPONENT","ticket":104273,"id":"ie11","firstTicket":13}`）。
- **为什么不确定**：三者都是可选，但**专业版写盘时一定写**（`FORMATLOG.md` 说 `editVersion` 是「保存时自动注入」）。生成时省略会不会导致「看起来是新文件被别的客户端改过」之类的判定，文档没说。
- **怎么验证**：生成两份（带 / 不带 `editVersion`/`firstTicket`）对比打开行为。

### Q12. 图框（title block）从哪来？

- **已知**：`Title Block` / `Border` / `SheetNumber` 等是一组 `ATTR`，`parentId` 指向一个「图框元件」（`COMPONENT`），真机 id 形如 `ie11`（`primitives/SCH_PAGE/attr.md`）。
- **为什么不确定**：**这个 `COMPONENT` 指向哪个符号文档？** 按 `TMSymbol.docType` 枚举，最可能是 `20 SHEET_SYMBOL`（图纸符号）或 `21 NONEELEC_SYMBOL`，但文档**没有**把「图框元件 ↔ docType 20」这条连线说出来。也没有图框的标准 `Width`/`Height`/`Region Start` 取值表。
- **怎么验证**：在专业版新建空白页（带默认图框）→ 导出 → 直接读那个 `COMPONENT` 的 `attrs.Symbols.uuid` 与 `ATTR` 全部键值。

### Q13. 多板 / 多页的 `zIndex` 语义

- **已知**：`TMBoard.zIndex`「表示排序层级，板子建议写负数压底（真机出现过 `-1`）」；`TMSchematic`/`TMPcb`/`TMSimulation` 的写盘侧对 0 或缺省一律写 `null`；`TMSheet`（原理图页）与 `TMSimulation` 是**原样透传**（各 `meta.md`）。
- **为什么不确定**：这是「谁大谁靠前」还是「谁小谁靠前」？`null` 排哪？跨文档类型排序（板 / 原理图 / 页 / PCB）是否共用一条序列？——未写。
- **怎么验证**：专业版里调换页序/板序，`diff` `zIndex` 的增减方向。

---

## P2：工具链细节

### Q14. 面板域 id 的 `e` 前缀是硬要求吗？

- **已知**：`t-element-id.md`「面板域**必带 `e` 前缀、共 17 字符**（如 `"e79b342e010515f9e"`）」。
- **为什么不确定**：是解码端硬校验（17 字符才认）还是约定？写错会不会整条被丢？未写。
- **怎么验证**：改一个面板图元 id 去掉 `e`，看专业版是否还渲染。

### Q15. `source` 字段的「库标识」指向什么？

- **已知**：`source` = `<来源条目 uuid>|<来源工程 uuid>`，第 2 段是**来源工程的 uuid**（不是库内路径），「读取端拿它去哪查：按 `|` 切开成 `[条目 uuid, 库标识]`，再用第 2 段当 `path`（库标识）去那个库里按第 1 段取条目」（各 `meta.md`）。
- **为什么不确定**：**「那个库」是哪个库**？个人库 / 系统库 / 团队库怎么区分？`path` 是 uuid 还是字符串路径（同一段话里既叫「库标识」又叫「`path`」）。工程内自建条目为空串，那**工程库**（`documents/DEVICE.md` 提到「DEVICE 文件存储在工程库中」）与**个人库**怎么区分？
- **怎么验证**：从个人库拖一个器件进工程 → 导出 → 读 `source`；再对比从「工程库」拖的。两次的第 2 段应当不同。

### Q16. 库工程（只有 SYMBOL/FOOTPRINT/DEVICE 的工程）怎么组织？

- **已知**：`documents/DEVICE.md` 说 DEVICE「存储在工程库中，是元件定义的核心数据」；`SYMBOL`/`FOOTPRINT`/`DEVICE` 都是独立 docType。
- **为什么不确定**：一个「库工程」的 `BOARD` / `SCH` / `PCB` 段要不要存在？库条目在 `.eprj3` 清单里怎么登记？——未写。
- **怎么验证**：专业版「新建库」→ 保存 → 看盘上结构。

### Q17. `NO_CONNECT` / ERC（电气规则检查）由谁执行？

- **已知**：`NO_CONNECT` 是 `ATTR` 的一个 key，值 `"yes"`/`"no"`（`primitives/SCH_PAGE/attr.md`）；`Global Net Name` 与导线 `NET` 的一致性「**设计规则会校验**」（同文件）。
- **为什么不确定**：这条「设计规则」是编辑器内置的 ERC 还是可配置的 `RULE`？`RULE` 的 `ERuleType` 里有没有 ERC 类？——未写。
- **怎么验证**：故意让 `Global Net Name` 与导线 `NET` 不一致，看专业版是否报错、报在哪个面板。

### Q18. 与 `easyeda-pro-file-format` 仓库的关系

- **已知**：本仓库 `FORMATLOG.md` 通篇在对比「V3 规范」与「V4 文档」，并引用实现路径（`lc-protocol` 的 `3.0/consistency/utils/list.ts` 的 `compareFn`、`ProConsistencyManager`、`ProOuterParser`、`lc-editor-common` 的 `DOCTYPE`、`pro-pcb`、`pro-sch`、`symbol-consistency-manager`）。
- **为什么不确定**：**这些源码不在本仓库**。「V3 规范」「V4 文档」是否就是 `easyeda-pro-file-format` 仓库？本任务按用户要求未访问该仓库（github.com 被 fake-IP DNS 拦截，且只允许 raw 抓取）。⇒ **V3/V4 与两个仓库的对应关系未确认**。
- **怎么验证**：`curl --ssl-no-revoke -sSL "https://raw.githubusercontent.com/easyeda/easyeda-pro-file-format/main/README.md"`（或 codeload 整包）读它的版本叙述，与本仓库 `FORMATLOG.md` 的「V3 规范 / V4 文档」逐条对齐。

### Q19. `1.5.0` 里「放宽必填」的字段，到底哪些是真可选？

- **已知**：`CHANGELOG.md` 1.5.0「依据真实导出语料放宽一批字段的必填约束（解码端本就允许缺省）」，列了原理图三域的 `groupId`、`TEXT/OBJ/CIRCLE/ATTR` 的 `locked`、`TSchAttr.strikeout`、`VIA` 的 `zIndex`/`unusedInnerLayers`/`propagationDelay`、`CANVAS` 的 `altSnapXSize`/`altSnapYSize`/`multiGridRatio`、`PREFERENCE` 的一批字段等。
- **为什么不确定**：这是**逐个打补丁式**的放宽，没有「哪些字段属于「写盘必产出 / 读盘可缺省」」的权威分类表。生成器要么**全部按最新 schema 写全**（安全但啰嗦），要么就得自己维护一份「真机缺省清单」。
- **建议**：**按最新 schema 写全**，不赌缺省。
- **怎么验证**：`git log -p -- schemas/` 看每个 schema 的 `required` 演变；或直接对真实样本跑 `validate-source.js --lenient`，统计哪些 `SCHEMA_REQUIRED` 在真机上高频缺失。

---

## 附：本任务自身的边界（诚实交代）

1. **没有实跑校验器**：仓库里没有 `node_modules`，`validate.js` 依赖 `ajv`/`ajv-formats`，**未执行**。所有关于校验器行为的结论都来自**读源码**，不是跑出来的。
2. **`validate-source.js` 是压缩 bundle**：规则码、集合常量、分支逻辑都能读出来（已整理进 `02-validator-notes.md`），但**函数名被混淆**，个别调用顺序（尤其 Y 轴规范化 `cr` 表在哪个阶段生效）未能 100% 确认。
3. **未访问 `easyeda-pro-file-format`**：按任务约束没走浏览器/`read_page` 访问 github.com；该仓库内容（epro2/eprj3 容器格式）**完全未纳入**本结论。
4. **未验证「能被专业版打开」**：手里没有 EasyEDA Pro 客户端，`01-format-object-model.md` §6 的最小工程清单是**从必填字段反推的结构下限**，不是经打开验证的结论。
5. **示例数据只抽样**：`examples/` 有 300+ 个文件，本任务只读了 `tm-sheet`/`tm-board`/`tm-config`/`tm-schematic`/`tm-pcb`/`tm-sch-component`/`t-wire`/`t-pcb-via`/`t-part` 等不足 10 个；**字段真值分布**（例如 `zIndex` 到底常用 -1 还是 null）未做统计。
