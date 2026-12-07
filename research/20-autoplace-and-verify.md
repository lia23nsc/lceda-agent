# 20 · 布局布线的自动化路径与同类项目能力边界

> **结论先行（6 条判断）**
> 1. **布线（routing）已经"可无人值守跑"，且不是 demo**：Freerouting 2.6.0 在本机以无头模式完成 DSN→SES，单板 1.0 s 出结果；同一引擎还有官方 REST API（`POST /v1/autoroute` 单轮返回 SES + 结构化 DRC）和官方 MCP server。嘉立创EDA 专业版侧，`PCB_Document.autoRouting()` / `startAutoRouting()`（作业模型）也是同一层能力。**L4 的阻塞点不是"能不能布"，而是"布出来的东西过不过 DRC 门禁"。**
> 2. **实测就打脸"一键可制造"**：同一份真实 2 层板，Freerouting 跑完是 `3 条未布通 + 77 条 clearance violation`，且违规条目里 `required 0.000 mm` —— 因为 **DSN 不承载板子的完整规则**。所以自动化必须把「布通率 / 违规数 / 违规类别」当成一等信息，而不是把"job COMPLETED"当成功。
> 3. **差分对、阻抗、等长在开源链路上基本拿不到保证**：Specctra DSN 没有差分对/阻抗语义，Freerouting 只能按 net class 的线宽/间距走；`IPCB_AutoRoutingProps` 的全部参数只有 `cornerStyle / ignoreNets / layers / optimization / RoutingNets`，**没有差分对/阻抗/等长参数**。这一步必须自研"事后检查 + 补偿重布"。
> 4. **自动布局是全链最薄的一环（L3 低）**：没有工业级开源实现。能跑的是研究原型（`pyplacer`、`CadMust-Neo`）和黑盒 GUI（KiCad 的 Auto-Place、EasyEDA 的"自动布局（预览版）"、`autoLayout()` 无参数）。`pyplacer` 自己给出的对标是：同一块 161 net 板，Quilter 99.4% 布通 vs pyplacer 最好 93.8%。
> 5. **商业工具里真正解决 layout 的只有两家**：Quilter（物理驱动 + schematic-informed placement）和 TopoR（拓扑布线 + 布线后移动元件保持拓扑）。Celus / JITX 卖的是"架构 + 参考原理图 + BOM"，**不解决布局布线**；Flux 是"AI 编辑器 + 自家布线工具"（$100/月起）；Adam 已转向机械 CAD / agent 编排；Instrumental 已转向制造端 AOI 检测。
> 6. **最值得自研的是"验证层"，不是"生成层"**：`kicad-cli sch erc`、`kicad-cli pcb drc --format json`、`kicad-cli gerber diff --exit-code-only`、`freerouting -drc`（输出 KiCad DRC v1 schema）、`eda.pcb_Drc.check()` 都已就位，**L5 的瓶颈是"指标怎么建模成测试台与判据"，不是缺工具**。

---

## 0. 判定口径与实测环境

### 0.1 证据分级（全文统一标记）

| 标记 | 含义 |
|---|---|
| 〔实测〕 | 本机跑过，命令与输出可复现（见各节"实测记录"） |
| 〔文档〕 | 官方文档/README 明确写了，未在本机跑 |
| 〔未确认〕 | 查不到或存在冲突，不做推断 |

### 0.2 本机实测环境（2026-12-05）

| 项 | 值 | 影响 |
|---|---|---|
| OS / Shell | Windows，MSYS Bash | — |
| Java | 只有 **Temurin JDK 21**（`C:\Program Files\Eclipse Adoptium\jdk-21…`） | **Freerouting 2.2.4 / 2.4.1 / 2.5.0 / 2.6.0 全部编译为 class 69 = Java 25**，用 21 直接 `UnsupportedClassVersionError`〔实测〕。补装 Temurin **JRE 25.0.5.1+2** 后才能跑 |
| Python | `py` = 3.8.10（32-bit）；另有一套 3.12（带 numpy 2.3.5） | 跑 `pyplacer` 必须用 3.12 那套（3.8 无 numpy）；32-bit 3.8 上 `pip install skidl` 失败〔实测〕 |
| Node | v24.21.0，npm 11.19.0（须用 `npm.cmd`） | npm registry 可用 |
| KiCad | **未安装，无 `kicad-cli`** | 所有 KiCad 结论均为〔文档〕 |
| EasyEDA Pro | **未安装** | 所有 EasyEDA 结论均为〔文档〕，但文档把接口签名写得很细 |
| 网络 | `github.com`/`codeload` 走 fake-IP，raw 与 codeload 需 `--ssl-no-revoke`；Maven Central 反而快（64 MB jar ~5 min）；pip 需 `--trusted-host pypi.org --trusted-host files.pythonhosted.org`（SSL 链被自签证书打断） | CI 化时必须显式带这些参数 |

### 0.3 本次实测用到的两份物料

- **真实 DSN**：`freerouting` 仓库 `fixtures/Issue313-FastTest.dsn`（42 235 B，2 层，1 个器件 `u1`，167 条 `(net …)` 定义，`(resolution mil 1000)`，规则 `(rule(clear 0.9184))` / `(rule(width 1.7767))`）。〔实测下载 → 解析〕
- **自造 KiCad 9 板**：60×40 mm，8 个 footprint（J1 排针 4 pin / U1 SOIC-8 / U2 LQFP-8 / R1-R3 0603 / C1-C2 0603），12 条 ≥2 pin 的 net，用于跑 `pyplacer`。〔实测：手写 `.kicad_pcb`，被 pyplacer 的解析器接受〕

---

## 1. 自动布线（routing）

### 1.1 Freerouting —— 唯一"能真的无人值守跑"的开源布线器

**形态**：Java 桌面程序 + CLI + 本地 REST API + MCP server（2026 年起三者同仓）。输入 Specctra `.dsn`，输出 `.ses`（也可输出 `.dsn`、Autodesk Fusion `.scr`）。

**实测记录（可复现）**

```bash
# 依赖：Temurin JRE 25（21 不行）
J25="C:/Program Files/Eclipse Adoptium/jre-25.0.5.10002-hotspot/bin/java.exe"

# 1) CLI 布线
"$J25" -jar freerouting.jar -de board.dsn -do board.ses \
  --gui.enabled=false --logging.file.enabled=false --router.autorouter.max_passes=5
```

输出（节选，真实日志）：

```
INFO Freerouting v2.6.0 (build-date: 2026-11-25)
INFO Hardware: 16 CPU cores, 632 CPU score, 5904 MB RAM
INFO Fanout stage completed: … escaped pins: 53/56 (94.6%)
INFO Auto-routing pass #1 … score 951.81 (3 unrouted and 77 violations)
INFO Optimization stage started … Baseline router score: 951.81, optimizer score: 385.09
INFO Step slide: 0 of 0 tried moves kept … vias 20 -> 20, incomplete connections 3 -> 3
INFO Job 'C031D3\30E25F' finished with state: COMPLETED (elapsed: 0.98 seconds)
INFO Successfully saved output file 'board.ses' (23432 bytes)
```

产物核验：`board.ses` 23 432 B，含 `(session …) / (placement) / (routes)`，**127 条 `(wire`、20 个 `(via`**，`(resolution mil 1000)`。〔实测〕

```bash
# 2) 机器可读的 DRC 报告（KiCad DRC v1 schema）
"$J25" -jar freerouting.jar -de board.dsn -do board2.ses -drc drc.json --gui.enabled=false
```
`drc.json` 首行即 `"$schema": "https://schemas.kicad.org/drc.v1.json"`，36 311 B，含 `unconnectedItems[]`，每条带 `description / pos / uuid`。〔实测〕——**这是"布线结果可被程序判定"的关键原语**。

```bash
# 3) 本地 REST API（无 GUI，无 API key）
"$J25" -jar freerouting.jar --gui.enabled=false \
  --api_server.enabled=true --api_server.authentication.enabled=false \
  --api_server.endpoints=http://127.0.0.1:37864
curl -s http://127.0.0.1:37864/v1/system/status
# → {"status":"OK","cpu_load":16.00,"ram_used":39,"ram_available":44,"session_count":0}
```

单轮复合布线 `POST /v1/autoroute`（本机实测 1.39 s 往返）：

```
status = COMPLETED      duration_seconds = 1.21
unrouted_connections = 3   clearance_violations = 77
normalized_score = 951.81  optimizer_score = 385.09
output keys ['SES']  SES len 23434
drc_summary.violations[0] = {"type":"clearance","severity":"error","layer":"1",
  "explanation":"Clearance violation between Via (net D3_1) and Pin u1.54624 (net D3_1) on 1:
   required 0.000 mm, found 0.000 mm (shortfall: 0.000 mm)", "expected_clearance_mm": 0.0, …}
```

**鉴权坑（真实踩到，必须写进实现）**：`/v1/autoroute` 要求三个头，缺一个就 400/500——
`Freerouting-Environment-Host: <Tool>/<Version>`（格式不合法 → 400）、`Freerouting-Profile-ID: <RFC4122 UUID>`（**必须是 UUID**，随手写字符串 → 500 "couldn't be authenticated"）。〔实测〕

**CLI 事实校正（读文档会读错的地方）**

| 说法 | 实测/文档结论 |
|---|---|
| `-de` 可直接吃 `.kicad_pcb` | **不行**。实测只给 `.kicad_pcb` → `ERROR Both an input file and an output file must be specified…`。`.kicad_pcb` / `.kicad_pro` / `.kicad_dru` / `.rules` 只能作 `-de a.dsn+b.kicad_pro` 的**附加项**〔实测 + 文档〕 |
| `--version` 可用 | **2.6.0 报 `WARN Unknown command line argument: --version` 并转去加载 `tutorial_board.dsn` 开 GUI**（不加 `--gui.enabled=false` 会挂住）〔实测〕 |
| 差分对/阻抗/等长 | **不承载**。DSN 只带 net class 的 clearance/width；KiCad 的自定义 DRC 规则（`.kicad_dru`）"只在显式 `-de` 传入时按最小间距翻译"，creepage/线宽等规则"翻译不了就报警告"。文档原文见 CLI 文档 `-de` 段〔文档〕 |
| 平面/铺铜 | DSN 把 zone 写成 plane，zone 的 clearance / min_thickness / thermal 参数丢失；只有显式传 `.kicad_pcb` 才读回。**回填后 refill 可能吃掉布线依赖的铜**〔文档〕 |
| 运行时长 | 小板上是秒级；官方 GUI 文档说"几分钟到几小时"（大板）〔文档〕 |
| 多层 | 本机实测**只覆盖 2 层**（fixture 就是 2 层）。多层靠 `--router.layers.routable=false,true,…` 与 `--router.layers.preferred_direction_horizontal=…` 逐层开关〔文档〕，**≥4 层的真实效果未实测** |

**官方集成面（这是最有价值的部分）**

| 通道 | 入口 | 说明 |
|---|---|---|
| CLI | `-de/-do/-drc/--router.*` | 单机批处理 |
| 本地 REST | `--api_server.enabled=true`，默认 `http://127.0.0.1:37864`，`/swagger-ui` 可交互 | 作业模型：`POST /jobs/enqueue`→`POST /jobs/{id}/input`（可传文件路径或 base64）→`POST /jobs/{id}/settings`→启动→轮询→`GET /jobs/{id}/output`；单轮：`POST /v1/autoroute` |
| MCP | `npx -y @freerouting/freerouting-mcp-server`（在线，需 API key）或本地 jar（离线） | 工具名：`autoroute_board`（单轮首选）、`enqueue_job`、`start_job`、`get_job_details`、`download_job_output_to_local_file`、`download_job_output_file` |
| Python SDK | `pip install freerouting-client` | 官方维护 |

**判定**：**这是"真能跑"的一档**。它给出的是"布通 + 违规清单"，不是一个"成品板"。**它的价值在把布线变成可判定的服务调用，而不在质量本身。**

- URL：<https://github.com/freerouting/freerouting> ／CLI 文档 <https://github.com/freerouting/freerouting/blob/master/docs/command_line_arguments.md> ／API <https://github.com/freerouting/freerouting/blob/master/docs/API/API_v1.md> ／MCP <https://github.com/freerouting/freerouting/blob/master/docs/API/MCP.md> ／Maven 制品 <https://repo1.maven.org/maven2/app/freerouting/freerouting/>

### 1.2 KiCad 内置布线器

- **没有自动布线器**〔文档，多源一致〕：KiCad 的 PCB 编辑器只有交互式布线器（push-and-shove / walkaround / highlight collisions）+ 差分对布线 + 等长/偏斜调谐；跨板自动布线靠 DSN/SES 往返外部工具。KiCad 10 也一样。
- **但有"自动布局"**：`Place → Auto-Place Footprints → Place Selected Footprints / Place Off-Board Footprints`，"attempts to optimally place footprints to simplify ratsnest connections"。**仅 GUI，无 CLI 入口**，目标函数只有飞线长度〔文档〕。
- **`kicad-cli` 能做什么（这才是自动化的抓手）**〔文档〕：`sch erc`、`sch export netlist/bom/pdf/svg`、`pcb drc`（`--format json`、`--exit-code-violations`、`--schematic-parity`、`--refill-zones`）、`pcb export gerbers/drill/position/odb/ipc2581/step`、`gerber info/convert/diff`（`diff --exit-code-only` 做回归）、`pcb import`、`fp upgrade`（**能吃 EasyEDA Pro 的 `.epro/.elibz`**）、`api-server`（headless IPC API server）。**没有任何 placement / routing 子命令。**
- 结论：KiCad 在这条链上是"**验证器 + 格式转换器 + 无头 IPC 宿主**"，不是布线器。

URL：<https://docs.kicad.org/master/en/cli/cli.html> ／Auto-Place：<https://docs.kicad.org/8.0/en/pcbnew/pcbnew.pdf>

### 1.3 TopoR（Eremex）

- **形态**：Windows 商业 EDA（独立布线器 + 布局能力），价格档位 `Startup $1990（≤4 信号层）/ Business $5990（≤8 层）/ Enterprise $9990`〔文档，站点标价〕。
- **格式**：可导入导出 ASCII（PCAD `.pcb`）、PADS `.asc`、**Specctra/Electra DSN+`.ses`**、Eagle `.brd`、Mentor HKP；导出 DXF / Gerber / Excellon。官方明确说"格式差异大，必然丢数据"〔文档〕。
- **真实技术特色（不是营销词）**：层内无优先走线方向 → 少平行线、少串扰；**保证该布局下过孔数绝对最少**；差分对自动布线 + 对内等长（可按规则设精度）+ 总线内多对等长；弧线布线；**"在有布线的板上移动元件，同时保持连接拓扑"**（橡皮筋式重布）〔文档〕。
- **自动化**：**〔未确认〕**。公开资料只有 GUI 操作与文件级 DSN/SES 往返，没找到 CLI/批处理/脚本 API 的官方说明。
- **已知落地坑**：TopoR 弧线在 KiCad 的 SES 导入里**会丢**，官方"approximate arcs"近似后分辨率低、易违反 DRC，社区要自己写脚本把弧打散成线段〔文档，第三方纪实〕。
- 判定：**"能跑出可制造产物"的一档，但闭源、无自动化证据、且只能当 KiCad 的外部布线器用。**

URL：<https://t.eremex.com> ／特性 <https://eremex.com/products/topor/features> ／拓扑保形移动 <https://eremex.com/products/topor/competitiveadvantages/uniquefeatures> ／格式手册 <https://eremex.com/support/documentation/461750.pdf>

### 1.4 嘉立创EDA 专业版（**本项目的主目标，结论最具体**）

**GUI 能力**（都有官方文档）

| 功能 | 入口 | 官方量化说法 |
|---|---|---|
| 自动布线 | 布线 → 自动布线 → 所有网络 / 所选网络 / 所选器件网络 / 设置 | "1000 元件、2000 Pin 规模，20 分钟内完成，布通率 ≥90%，DRC 错误 ≤10" |
| 布线引擎 | 设置弹窗 | **JRouter（质量好）/ HRouter（速度快）**，默认 JRouter；迭代数 1–100；单次迭代时间 5–120 s；拐角 45°/90° |
| 自动布局 | 布局 → 自动布局 | **"目前仅是体验阶段（预览版）"**；按板框摆放，无板框则自造最优矩形框；"不能完全替换人工" |
| 草图自动元件布局 | 布局 → 草图自动元件布局 → 矩形/多边形/圆形 | 框选区域后在区域内完成摆放 |
| 自动位号布局 | 布局 → 自动位号布局 | 丝印位号避让/方向/拥塞策略 |
| DSN/SES 往返 | 导出 → Autoroute(DSN) / 导入 SES | 官方点名第三方工具：Freerouting、ELECTRA、**TopoR** |

**可编程表面（★这一节决定项目架构）**

1. **扩展 API（编辑器内 JS，BETA）**：
   - `PCB_Document.autoRouting(props?: IPCB_AutoRoutingProps): Promise<IPCB_AutoRoutingResult>` —— 参数仅 `cornerStyle / existingPrimitiveMode / ignoreNets / layers / optimization / RoutingNets`；结果含 `success / successNetsCount / totalNetsCount / failedNets / duration`。**内部有固定 900 s 硬上限，CLI 的 `--timeout` 无法覆盖；超时/失败不提交几何**（"超时后 `save()` 可能仍为 0/0"）。
   - `PCB_Document.startAutoRouting(props): Promise<ISYS_JobHandle>` —— **作业模型**，配 `getAutoJobStatus / getAutoJobLog / cancelAutoJob`；`optimization` 等参数同上，只有 `completed` 才提交几何。
   - `PCB_Document.autoLayout(): Promise<IPCB_AutoLayoutResult>` —— **无参数**（无法控制算法），文档只说"预期执行较长时间"。
   - `importAutoRouteJsonFile / clearRouting / importChanges(undefined, true)`、`PCB_Drc.check()` / `checkDetailed()`、`PCB_ManufactureData.getGerberFile/getBomFile/getDsnFile/getAutoRouteJsonFile(ForJRouter)/getAutoLayoutJsonFile`。
   - `SCH_Document.autoRouting({uuids, netlist, designatorDeviceTypeMap})` —— 原理图侧也有自动布线（BETA）。
2. **桌面客户端 CLI（`easyeda-pro`，v4.1.70+，把"无人值守"落地的那一层）**：
   - `easyeda-pro doctor` 探活；`open --path <工程> [--headless]` 拿 session id；`invoke --session <id> --code/--code-file/--fn --timeout` 在编辑器里执行任意 JS（因此**能调上面全部扩展 API**）；`session list/close --destroy/abort`；`doc api` 查 API 参考；`--mcp stdio|http --port` **直接当 MCP server**。
   - 官方 `cli-for-ai.md` 给了一条端到端示例：画板框 → `importChanges` → `runAutoJob(() => startAutoRouting({optimization:2}))` 轮询 → 截图 → `save()` → `pcb_Drc.check()` → 导出 Gerber/BOM/坐标。
   - 明确限制：**必须桌面版**（浏览器版没有 session/bridge）；`invoke` 超时**不中断**代码，晚到的结果被丢弃；OS 命令行 ~32 KB 限制，大脚本用 `--code-file`；组件操作按 20–25 个一批。
3. **官方/社区扩展**：`easyeda/eext-kirouting-integration` 把 **KiCadRoutingTools（Rust 加速 A\*）** 桥进专业版，宣称覆盖单端 A\*、差分对、电源平面过孔、BGA/QFN 扇出、DDR4 等长、阻抗随叠层算线宽。

**判定**：**GUI 与 API 两条路都真存在，"自动布局/自动布线"都能被脚本触发**；但——
- `autoLayout()` **零参数**，等于"黑盒摆一下"，不能用参数约束（连接器贴边、去耦就近、热分区都得自己在调用前后处理）；
- `autoRouting()` 的参数面**不含差分对/阻抗/等长**，这些只能靠 net class / 规则库里预先设好，或者事后校验；
- BETA + 900 s 上限 + "超时不提交"这三条决定了：**必须用作业模型 + 分阶段落盘，不能指望一次 invoke 干完**。

URL：自动布线 <https://prodocs.easyeda.com/cn/pcb/route-auto-routing> ／自动布局（预览版）<https://prodocs.lceda.cn/cn/pcb/layout-auto-layout> ／草图自动布局 <https://prodocs.easyeda.com/cn/pcb/layout-sketch-auto-layout> ／DSN 导出 <https://prodocs.easyeda.com/en/pcb/export-auto-router-dsn> ／`autoRouting` <https://prodocs.easyeda.com/en/api/reference/pro-api.pcb_document.autorouting.html> ／`startAutoRouting` <https://prodocs.easyeda.com/en/api/reference/pro-api.pcb_document.startautorouting.html> ／`autoLayout` <https://prodocs.easyeda.com/en/api/reference/pro-api.pcb_document.autolayout.html> ／参数 <https://prodocs.easyeda.com/en/api/reference/pro-api.ipcb_autoroutingprops.html> ／CLI <https://prodocs.easyeda.com/en/api/guide/cli.html> ／给 AI 的 CLI 文档 <https://prodocs.easyeda.com/storage/texts/api/guide/cli-for-ai.md> ／制造数据类 <https://prodocs.easyeda.com/en/api/reference/pro-api.pcb_manufacturedata.html> ／KiRouting 扩展 <https://github.com/easyeda/eext-kirouting-integration>

### 1.5 开源迷宫布线（A\* / Lee）在 PCB 场景的现成实现

结论先说：**独立实现的 Lee/A\* 只是"内核"，不是"布线器"**。工程价值 90% 在扇出、拆线重布、拥塞协商、平面连接、DRC 回环这些外围。现成可用的有四类：

| 项目 | 语言 | 真能跑? | 输入/输出 | 关键能力 | 局限 | URL |
|---|---|---|---|---|---|---|
| **Freerouting** | Java | **是**〔实测〕 | DSN → SES / DSN / SCR | 扇出 + rip-up & retry + 优化器（via/bend/length）+ `-drc` | 无布局；DSN 丢规则；差分对仅 net class 级 | 见 1.1 |
| **KiCadRoutingTools** | Python + Rust | 是〔文档〕 | 直接读写 `.kicad_pcb`（KiCad Python）+ CLI | Rust 加速 A\*、MPS 网络排序、差分对、电源平面 Voronoi 分区、BGA/QFN 扇出、DDR4 等长、阻抗算线宽、匈牙利算法做交换优化 | 需要 KiCad Python 环境；项目较新 | <https://github.com/drandyhaas/KiCadRoutingTools> |
| **Trouting** | Python（插件） | 是〔文档，作者在 KiCad 论坛征集测试〕 | 直接读写 `.kicad_pcb` | **协商拥塞（PathFinder，来自 FPGA 布线）一次性布全网**、预测 zone 填充并缝合孤岛、读 `.kicad_pro`/`.kicad_dru` 规则、**跑 KiCad 自己的 DRC 并报告新增项**、**布线失败时给出"移动/旋转哪个器件"的建议且每条建议都真的重布验证过** | 面向"2 层 + 背面 GND 铺铜"的常见板；KiCad 9 Linux/Win64（macOS 未测）；MIT | <https://github.com/TommyHolt/trouting> ／<https://forum.kicad.info/t/trouting-a-new-autorouter-plugin-for-kicad-9-and-10-looking-for-testers/72457> |
| **tscircuit autorouter** | TS | 是（web/API） | `SimpleRouteJson` → 布线结果 | 有**托管 autorouting API**，也支持 `autorouter.algorithmFn` 自定义算法；有 `@tscircuit/dsnts` 做 DSN 类型化绑定 | 与 KiCad/EasyEDA 生态是"另一条轨道" | <https://docs.tscircuit.com>（`web-apis/autorouting-api`、`advanced/create-or-use-custom-autorouter`）／<https://github.com/tscircuit/dsnts> |

**判断**：如果目标是"给 Agent 一个能真正布通的引擎"，**Freerouting（服务化，最稳）+ Trouting/KiCadRoutingTools（更懂 KiCad 规则，且 Trouting 自带布局反馈）**是唯一现实的组合；自己从 Lee/A\* 写起，等于重写扇出、拆线、拥塞、平面连接四件套，投入产出比极差。

---

## 2. 自动布局（placement）

### 2.1 有没有成熟开源实现？——**没有工业级，只有能跑的研究原型**

| 项目 | 形态 | 真能跑? | 目标函数 | 约束 | 输出 | URL |
|---|---|---|---|---|---|---|
| **pyplacer** | Python CLI（需 numpy） | **是**〔实测〕 | `hpwl + overlap + oob + congestion + exit` | 板框、courtyard 重叠、布线通道拥塞；`J*`/`H*` 视为固定 | 写回 `.kicad_pcb` | <https://github.com/ajokela/pyplacer> |
| **CadMust-Neo** | KiCad Action Plugin（纯 Python，零依赖，KiCad 9） | 是〔文档〕 | 总线长（可排除电源网） | 板框（矩形/多边形）、courtyard 重叠、keep-out、器件组刚性移动、多起点 | 写回板子（支持 Undo） | <https://github.com/remiblokker/CadMust-Neo> |
| **KiCad Auto-Place Footprints** | GUI 内置 | 是〔文档〕 | 飞线长度 | 板框；可只摆板外器件 | 直接改板 | <https://docs.kicad.org/8.0/en/pcbnew/pcbnew.pdf> |
| **EasyEDA `autoLayout()` / 布局→自动布局** | 扩展 API / GUI | 是（BETA，本项目无客户端未实测） | **未公开** | 板框（无框则自造） | 直接改板 | 见 1.4 |
| **TopoR 拓扑保形移动** | 商业 | 是（GUI） | 保持连接拓扑的元件位移 | 已有布线 | 直接改板 | <https://eremex.com/products/topor/competitiveadvantages/uniquefeatures> |
| **circuit-synth `placement_algorithm="hierarchical"`** | Python→KiCad | 是〔文档〕 | 分组网格摆放 | 无 | `.kicad_pcb` | <https://circuit-synth.readthedocs.io/en/latest/api.html> |

**pyplacer 实测记录**（自造 60×40 mm 板，8 footprint / 12 net，200 iterations × 若干 plateau）：

```
loaded …  8 footprints (1 fixed, 7 movable)   12 nets with >=2 pads
board outline: (0.0, 0.0, 60.0, 40.0)
initial cost: 1165.0  (hpwl=220.5, overlap=4.6, oob=0.0, cong=0.0, exit=142.7)
final cost:   141.5  (hpwl=134.7, overlap=0.0, oob=0.0, cong=0.0, exit=1.3)
improvement: 87.9%     finished in 12.8s (108000 moves, 29655 accepted)
```
坐标确实变了：`U1 (30,20)→(17.7,17.3)`、`U2 (34,34)→(29.6,13.1)`，`J1` 固定在 `(4,8)`，其余 R/C 向 J1/U1 聚拢。〔实测〕

**这个原型自己也承认上限**（README「Honest Expectations」，一块 161 net 的 Arduino Giga shield 板）：

| 工具 | 布通率 |
|---|---|
| Quilter（商业） | **99.4%**（1 net 未布） |
| pyplacer（64 seed 里最好） | **93.8%**（10 net 未布） |
| pyplacer（典型） | 87–90% |

→ **"布局差 10% 布通率"就是 L3 与 L4 之间的真实落差**，这也是"布局 → 布线 → 再调布局"必须闭环的直接证据。

### 2.2 常见做法与"能不能迁移"

| 方法 | 代表 | 迁到 PCB 的可行性 | 关键差异 / 坑 |
|---|---|---|---|
| **模拟退火 SA** | pyplacer、CadMust-Neo | **高**（当前唯一可用的开源路线） | 目标函数易写（HPWL + 重叠 + 越界 + 拥塞），难点在"合法化"：courtyard 重叠、极性方向、连接器朝向、禁布区 |
| **力导向 / 二次布局 + 合法化** | 芯片级（ePlace/RePlAce 血统） | 中 | 芯片是"密度均匀 + 海量标准单元"；PCB 是"少量大器件 + 固定连接器 + 强方向性"。直接搬会在"大器件把小器件挤飞"上翻车，需要先固定锚点（连接器/安装孔）再做局部力导向 |
| **规则聚类（功能模块分组 + 去耦就近 + 连接器边沿）** | 人类工程师的默认做法；TopoR/KiCad 的 autoplace 都只有一部分 | **高，且这是最该先做的** | 它不是"算法"而是"约束": ①按 net 图聚类（模块分组）②去耦电容到电源引脚距离上限 ③连接器/接口贴边并定朝向 ④晶振/天线/大电流路径的禁布与邻接 ⑤手工返修可达性（元件间距、极性同向）。**这些约束目前没有任何开源库替你表达** |
| **协商拥塞 / 分析式布线驱动布局** | Trouting 的"移动建议"、Quilter 的 physics-driven | 中（需要布线器在同一进程里） | 好处是"布局好坏由能不能布通来定义"，而不是由 HPWL 代理。代价是每次评估都要真布一遍 |

### 2.3 布局质量怎么量化

| 指标 | 现成实现 | 自研量 | 说明 |
|---|---|---|---|
| **HPWL**（半周长线长） | **无专门库，自己写 ~20 行**（按 net 取所有 pad 的 bbox，×2 求和；pyplacer 内部就是这么做的） | 极小 | 换算子（如 log-sum-exp）也简单；注意排除电源网，否则 GND 主导指标 |
| 拥塞 | pyplacer 有 L 形探测的粗网格拥塞图 | 小-中 | 更准的要用布线器试布 |
| 热 | 无开源 PCB 级现成库 | 大 | 需要功率模型 + 铜面积/过孔热阻 + 简化 2D 求解；**建议先做"功率密度分区"规则，不做数值仿真** |
| 可装配性 | 无 | 中 | 可用几何规则表达：courtyard 间距、极性/朝向一致率、连接器可达方向、返修间隙、"同封装同朝向"比例 |
| 布线可布性（最强指标） | **有**：调布线器跑一遍，读 `unrouted_connections` / `clearance_violations` / `normalized_score` | 小 | Freerouting 的一次 API 调用 1.2 s〔实测〕，完全够做"布局候选 × 布线评分"的搜索 |

**判断**：**"用布线器当布局的评分函数"是这条链上性价比最高的自研点**——把 L3 的评估问题降维成 L4 的既有能力。

---

## 3. 同类项目真实能力（逐个说清"能跑出什么产物"）

### 3.1 工具对比表

| 名称 | 形态 | 输入 | 输出（**真实产物**） | 自动化可调用性 | 局限 | URL |
|---|---|---|---|---|---|---|
| **Freerouting 2.6** | Java CLI/API/MCP | `.dsn`（+`.ses/.rules/.kicad_dru/.kicad_pro/.kicad_pcb`） | **`.ses` 布线 + `-drc` KiCad schema JSON** | **CLI + REST + MCP + Python SDK**〔实测 2 项〕 | 不布局；DSN 丢规则；要 JRE 25 | 1.1 节 |
| **KiCad + kicad-cli** | 桌面 + CLI | `.kicad_pcb/.kicad_sch` | Gerber/ODB++/IPC-2581/STEP/position/**DRC JSON/ERC 报告** | CLI 全自动（除布局布线） | 无 autorouter；autoplace 仅 GUI | <https://docs.kicad.org/master/en/cli/cli.html> |
| **嘉立创EDA 专业版** | 桌面 + 扩展 API + **CLI/MCP** | `.eprj3` 工程 / JS API | **工程文件 + Gerber/BOM/坐标/IPC-2581/ODB++** | `easyeda-pro invoke` 可跑 `autoRouting/autoLayout/DRC` | BETA；900 s 硬上限；参数面窄 | 1.4 节 |
| **TopoR** | 商业 GUI | DSN/PADS/PCAD/Eagle/HKP | `.ses` + Gerber/Excellon/DXF | 〔未确认〕 | 闭源、贵、弧线与 KiCad 不兼容 | 1.3 节 |
| **tscircuit** | TS/React 代码 | `.circuit.tsx` | **circuit-json → Gerber + BOM CSV + PnP CSV（zip）**；另有 KiCad 库导入 | `tsci` CLI（`build/export/snapshot/check/simulate/quote`）+ web + **autorouting API** | 制造文件导出官方只写了 web GUI 路径；`export` 的具体格式未确认 | <https://github.com/tscircuit/tscircuit> ／<https://docs.tscircuit.com/guides/understanding-fabrication-files> ／<https://github.com/tscircuit/cli> |
| **atopile** | 声明式 `.ato` 语言 + 编译器 | `.ato` | **`.kicad_pcb` 更新 + 模块化选型 + 编译期检查（Python 可写自定义 Check）** | `ato build`（CLI）+ VS Code 扩展 | 布局布线仍回 KiCad 手工；不是布线器 | <https://github.com/atopile/atopile> ／<https://atopile.io/> |
| **SKiDL** | Python 库 | Python 代码 | **网表**（KiCad netlist / XML BOM / DOT）+ **可编辑 KiCad 原理图（placed & routed 的原理图）** + 内置 **ERC** | 纯 Python，天然可脚本化 | 不产出 PCB 布局布线 | <https://github.com/devbisme/skidl> |
| **circuit-synth** | Python 库 | Python 代码 | `.kicad_pro/.kicad_sch/.kicad_pcb` + **Gerber/drill（靠 `kicad-cli`）** + BOM + PDF | Python API（`generate_kicad_project/generate_gerbers/generate_bom`） | **强依赖 KiCad 8+ 与 `kicad-cli`**；布局只有 `hierarchical/simple` 网格；仿真靠外部 SPICE | <https://github.com/circuit-synth/circuit-synth> ／<https://circuit-synth.readthedocs.io/en/latest/api.html> |
| **pcbflow** | Python 库（CuFlow 血统） | Python 画笔式 API | **直接写 Gerber/Excellon**（不经过 KiCad） | 纯 Python | 布局布线是"程序化手绘"，**没有自动布线器**；板子复杂度上限低 | <https://github.com/michaelgale/pcbflow> |
| **Quilter.ai** | SaaS（物理驱动 AI） | 原理图/网表 + 约束 | 完整 layout（多候选）+ 布线 | API〔未确认〕 | 闭源付费；benchmark 来自其自家博客 | <https://quilter.ai> ／<https://www.quilter.ai/blog/schematic-informed-placement> |
| **Celus** | SaaS | 需求 → 架构 | **框图 + 参考原理图 + BOM**（导出 Altium/KiCad/Xpedition/Fusion） | 平台内 agentic 工作流（beta） | **不做 PCB 布局布线**；宣称 3–6 万工程师在用 | <https://celus.io/news/celus-brings-ai-agents-to-architecture-and-component-decisions-in-electronics-design> |
| **JITX** | 代码化 EDA（Python/自研 DSL） | 代码 | 板级结构 + 约束检查；导出 KiCad/Altium | 代码即接口 | **未列 autorouting**；CERN-OHL-P v2 设计免费，商用走 Enterprise | <https://www.jitx.com/pricing> |
| **Flux.ai** | 浏览器 EDA + AI | 自然语言/原理图 | 原理图 + PCB + Gerber；**自研布线工具** | 未确认 API | **无免费试用**；Build $100/月 · Pro $250 · Teams $500（2026-11 第三方页） | <https://flux.ai/p/blog/ai-hardware-design-more-work-per-credit> ／<https://g2.com/products/flux-ai-flux/pricing> |
| **Adam** | AI CAD | 文本/图 | 机械 CAD（Text-to-CAD）；后转向"编排 CAD/CAE/PLM 的 agent 工作台" | — | **不是 PCB 工具**，"AI 做 PCB"的传闻不成立 | <https://www.ycombinator.com/launches/MfX-adam-ai-co-pilot-for-cad> ／<https://www.linkedin.com/company/adamcad> |
| **Instrumental** | SaaS（制造质量） | 产线图像 | **AOI 缺陷检测 / 良率分析** | — | **已不在设计端**，"AI 自动布局"是旧叙事 | <https://instrumental.com/resources/company/instrumental-introduces-synchronized-learning-for-high-density-connectors> |
| **AnalogCoder**（学术） | Python + LLM agent | 自然语言需求 | **模拟电路拓扑 + 器件参数（Python 代码）**，用 SPICE 反馈自纠 | 可跑（AAAI'25 Oral，代码开源） | **不产出 PCB**；只到"电路级"；基准是拓扑/指标，不是可制造性 | <https://arxiv.org/abs/2405.14918> ／<https://github.com/laiyao1/AnalogCoder> |

### 3.2 三个必须说清的"能力边界"

1. **tscircuit 是"真能出制造文件"的一档，但导出路径偏 web**：官方 fabrication 文档只写 web（`File > Export > Fabrication Files`），产物是 `gerbers/ + bill-of-materials.csv + pick-and-place.csv` 的 zip；CLI 有 `tsci export / build / snapshot / check / simulate / quote`，但 **`tsci export` 支持哪些格式未确认**。它的 autorouting 是"自己一套 + 可插自定义算法"，与 KiCad/EasyEDA 生态不通用（有 `@tscircuit/dsnts` 做 DSN 绑定，可作转换桥）。
2. **atopile / SKiDL / circuit-synth / pcbflow 分属四个不同层次**，混为一谈会做错架构：
   - atopile = **语言 + 编译器 + 检查框架**（最强的是"规则即代码"：`@Check.register_post_instantiation_design_check` 里用 Python 写"每个 I2C 总线必须有上拉"，不满足就 `raise UnfulfilledCheckException`）；
   - SKiDL = **网表 + ERC 的 Python 前端**（还能吐"可编辑 KiCad 原理图"）；
   - circuit-synth = **Python → KiCad 工程 + 用 kicad-cli 导 Gerber**（必须有 KiCad）；
   - pcbflow = **绕过 EDA 直接画 Gerber** 的低层库（适合简单板、不适合当主路径）。
   **没有一个是"自动布局布线"工具。**
3. **商业侧的营销话术识别**：
   - "AI 生成整块板" → 实际交付的是 **框图/参考原理图/BOM**（Celus）或 **可编辑原理图 + 需人工收尾的 layout**（Flux）；
   - "AI 自动布局" → 真正做到的只有 Quilter（物理驱动 + schematic-informed placement，有第三方可复现的布通率对比）和 TopoR（拓扑 + 保形移动）；
   - "Adam / Instrumental 做 PCB" → **都不做**：Adam 在机械 CAD / agent 编排，Instrumental 在制造 AOI。

### 3.3 学术侧：LLM 做电路/PCB 设计的真实进展

| 工作 | 年份 | 做了什么 | 验证方式 | 代码 | 离"可制造 PCB"还差什么 |
|---|---|---|---|---|---|
| **AnalogCoder**（AAAI 2025 Oral）<br>arXiv:2405.14918 | 2024/2025 | 训练-free 的 LLM agent，**把模拟电路设计表述为 Python 代码生成**；带"反馈增强"自纠流程 + 可复用子电路工具库 | **SPICE 仿真**（ngspice + PySpice 作后端）；基准覆盖多类模拟任务，成功设计 20 个电路（比标准 GPT-4o 多 5 个） | 开源 <https://github.com/laiyao1/AnalogCoder> | **只到电路拓扑+参数**，不涉及封装/布局/布线/DFM；指标是"功能是否实现"，不是"能否制造" |
| **LLM for EDA 综述**<br>arXiv:2508.20030 | 2025 | 系统盘点 LLM 在 EDA 各环节的能力/局限/机会 | 综述 | — | 指出生态性缺口，本身不产出设计 |
| **Back to the Future: Rethinking EDA Infrastructure for Agentic Systems**<br>arXiv:2610.06790 | 2026 | 论证现有 EDA 基础设施不适配 agentic 验证 | 统计：**约 74.6% 的 LLM×EDA 研究集中在静态 RTL 代码生成**，后仿真验证与波形调试几乎空白 | — | 直接印证本项目判断：**"生成"拥挤、"验证"空缺** |
| **kicad-pycbnew**<br>arXiv:2609.27522 | 2026 | 面向自动化、高精度 PCB 生成的 Python 框架（MIT），附已验证样例板 | 样例板（梯形 RPC 读出板等） | 论文称 MIT 发布 | 偏"程序化建模 + 精确几何"，不含自动布局布线算法 |

**判断**：学术侧已经把"**LLM 生成 + 仿真反馈闭环**"跑通了，但闭环的判据全是**电路级指标**。要接到 PCB，中间缺的正是本项目 L3/L5 那两段：**布局约束的表达** 与 **寄生反算回网表**。换句话说：**学术成果可以直接借"闭环范式"，不能直接借"闭环对象"。**


---

## 4. 电路正确性验证的可程序化手段

### 4.1 网表级 ERC

| 手段 | 形态 | 能查什么 | 自动化 | 证据 |
|---|---|---|---|---|
| **`kicad-cli sch erc`** | CLI | 悬空引脚、驱动冲突、电源引脚未驱动、未连接等 KiCad ERC 全量规则；`--format json` / `--exit-code-violations` 可进 CI | 高 | 〔文档〕<https://docs.kicad.org/master/en/cli/cli.html> |
| **`kicad-cli pcb drc --schematic-parity`** | CLI | **PCB 与原理图一致性**（漏器件/多器件/网络不一致） | 高 | 〔文档〕同上 |
| **SKiDL ERC** | Python 库 | "unconnected pins、drive conflicts、power connection errors"（README 原话） | 高（纯 Python，无 EDA 依赖） | 〔文档〕<https://github.com/devbisme/skidl> |
| **嘉立创EDA `eda.pcb_Drc.check()/checkDetailed()`** | 扩展 API | 板级 DRC；返回逐条违规 | 中（依赖打开的编辑器会话） | 〔文档〕见 1.4 |
| **Freerouting `-drc` / `GET /jobs/{id}/drc`** | CLI/API | 布线后连通性 + 间距违规（KiCad DRC v1 schema） | **高**〔实测〕 | 见 1.1 |
| **自研网表比对** | — | 设计 IR ↔ 导出网表的集合 diff（本项目已具备校验器思路，见 `research/02-validator-notes.md`） | 高 | — |

**判断**：ERC 这一层**没有必须自研的技术难点**，只有"选哪个当权威"的问题。建议：**KiCad ERC 语义为准（生态最全）+ 自研"设计 IR → 网表"的确定性导出**；SKiDL 的 ERC 价值在"不装 EDA 也能查"，适合做 CI 的第一道闸。

### 4.2 仿真：ngspice / PySpice 做"关键指标复验"

**接口形态（这是可行性判断的核心）**

| 层 | 形态 | 事实 |
|---|---|---|
| **ngspice** | 独立可执行 + 共享库 | 批处理模式 `ngspice -b deck.cir` 跑网表、出 raw 文件/测量结果；`-shared` 版导出 C API 供宿主进程调用 |
| **PySpice 1.5** | Python 绑定 | PyPI 自述：**"implement an Ngspice shared library binding using CFFI"**，支持 ngspice 与 Xyce，Linux/Win/macOS，GPLv3。**→ 必须有 ngspice 的 shared library（Windows 上是 DLL）才能仿真**，光 `pip install PySpice` 不够 |
| **AnalogCoder 的做法** | 参考实现 | 明确要求 `PySpice ≥ 1.5` + `ngspice` 作为 SPICE 后端（README 给的安装方式是 conda-forge 装 ngspice、PySpice 走源码装），闭环 = **LLM 生成 Python 电路代码 → SPICE 仿真 → 指标不达标就带着报错重写** |

**用 Spice 复验"压降 / 纹波 / 分压 / 时序"的可行性逐项判断**

| 指标 | 可行性 | 怎么做 | 坑 |
|---|---|---|---|
| 分压 / 直流工作点 | **高** | `.op` + 节点电压断言 | 几乎无坑，适合当第一条闭环 |
| 压降（LDO/DCDC 输出、走线压降） | **中高** | DC sweep / `.op` 看负载点电压 | 器件模型质量决定一切；走线电阻要自己按铜厚/线宽算进去（SPICE 里这是"外加元件"，不是布线器给的） |
| 纹波 | **中** | 瞬态 `.tran` + 稳态窗口 FFT/峰峰值 | 需要开关模型的**平均模型**（否则 tran 步长爆掉）；仿真时间常数大，CI 里要限时长 |
| 时序（上电时序、复位延时、RC 时间常数） | **中高** | `.tran` + `.meas` 语句（`TRIG/TARG`） | 判据要写成 `.meas` 才可机读；跨模块时序需要行为级模型 |
| 阻抗/信号完整性（USB/HDMI/DDR） | **低** | 需要 IBIS/传输线 + 场求解 | **超出 SPICE 能力边界**，别在这层承诺 |

**结论**：**"指标闭环复验"在 L5 上是"中"可行性，且必须收敛到 3–5 个可机读指标（`.meas`）**，而不是"仿真一下看看波形"。AnalogCoder 已经证明这条路在"电路级"能自纠（20 个电路，比 GPT-4o 多 5 个），但它**只到电路，不到 PCB**——PCB 侧的寄生（线长/回路面积/铜厚）需要你把布线结果反算成寄生参数注回网表，这一步是**纯自研**。

URL：<https://pypi.org/project/PySpice/> ／<https://ngspice.sourceforge.io/> ／<https://github.com/laiyao1/AnalogCoder>

### 4.3 电源树 / 引脚复用 / 电平兼容：**没有现成库，必须自研**

检索结论（均为〔未确认〕"找不到成熟库"，而非"确认不存在"）：

- **电源树校验**：没有通用开源库。工程上可行的替代是"**图检查 + 数值检查**"：把电源域建成有向图（source→regulator→rail→load），检查 ①每个 load 的电压/电流/上电顺序有来源 ②每条 rail 的裕量（负载总和 vs 器件额定）③去耦数量 vs 手册要求。
- **引脚复用/冲突**：MCU 侧只有厂商配置工具（STM32CubeMX 之类，非库化）；PCB 侧要自己建"pin → 可用功能集 → 已占用功能"的表，做**冲突检测 + 约束传播**。
- **电平兼容**：有零散工具（如网页版 compatibility checker）和 KiCad 的 `Logic_LevelTranslator` 符号库，但**没有可直接调用的判定库**。规则本身很简单（Voh/Vih、Vol/Vol、开漏需上拉、双向需方向控制），**自研成本低（几十条规则）**，难点在数据（要抓器件手册的 IO 电平表）。
- **可复用的范式**：**atopile 的 Check 框架**——用 Python 类 + 装饰器把"每条 I2C 必须有上拉"写成编译期检查，是这个方向最好的工程样板。

URL：<https://atopile.io/>

### 4.4 几何/制造侧的自动化（比 ERC 更成熟）

| 手段 | 用途 | 证据 |
|---|---|---|
| `freerouting -drc out.json` | 布线后连通/间距，KiCad DRC v1 schema | 〔实测〕36 KB JSON |
| `kicad-cli pcb drc --format json --exit-code-violations --schematic-parity --refill-zones` | 板级 DRC + 原理图一致性，退出码可当门禁 | 〔文档〕 |
| `kicad-cli gerber diff --exit-code-only` | **改版回归**：判断两次出图是否只差预期部分（`--no-align` 还能抓绝对位移） | 〔文档〕 |
| `kicad-cli pcb export gerbers/drill/position/odb/ipc2581` | 制造四件套 | 〔文档〕 |
| `pygerber gerber convert png` | 把 Gerber 渲成图**给人/多模态模型看**（DRC 过了≠层叠没错） | 〔文档，第三方实践〕<https://github.com/absmach/synth/blob/main/docs/kicad-workflows.md> |
| `eda.pcb_ManufactureData.getGerberFile/getBomFile/...` | EasyEDA 侧同类能力（含 IPC-2581C、IPC-D-356A、ODB++） | 〔文档〕 |

---

## 5. 能力矩阵 L1–L5

> 读法：**可行性 = 今天用现成工具 + 有限自研能稳定做到的概率**。"自研量"只算"没有现成实现、必须自己写"的部分。

| 层 | 定义 | 可行性 | 依赖的具体工具链 | 必须自研 | 判定理由（证据） |
|---|---|---|---|---|---|
| **L1 网表正确** | 连接关系、器件/封装绑定、单电源域内无冲突 | **高** | `kicad-cli sch erc` / SKiDL ERC / EasyEDA NET+DRC / 自研 netlist diff | 设计 IR → 网表的确定性导出；封装-pin 映射表 | ERC 三方都有；缺的是"以谁为准"和可复现导出 |
| **L2 原理图可读可编辑** | 打开后可选中/拖动/连线，无悬空引用，人能看懂 | **高** | EasyEDA `.eprj3` 记录流 + 官方 `validate-source.js`；KiCad `.kicad_sch` + `kicad-cli sch export pdf/svg`；SKiDL 可吐可编辑 KiCad 原理图 | 图页布局/可读性规则（分区、走线正交、标注不重叠）；"可读性"量化 | 格式侧本项目已有实证（`research/01`、`research/02`）；剩的是版式质量 |
| **L3 布局可用** | 满足结构/装配/去耦约束，且"布得通" | **低–中** | `pyplacer` / `CadMust-Neo`（SA 原型）· KiCad Auto-Place（GUI）· EasyEDA `autoLayout()`（**黑盒无参数**）· TopoR 保形移动 ·（评分用）Freerouting 一次调用 | **约束模型**（连接器贴边/朝向、去耦距离、功率密度分区、返修间隙、极性一致）+ **布局质量评估器**（HPWL/重叠/拥塞/可布性）+ 搜索循环 | 无工业级开源；pyplacer 自认 93.8% vs Quilter 99.4%；EasyEDA 自动布局官方标注"预览版""不能完全替换人工" |
| **L4 布线可制造** | 布通率达标、DRC 零 error、层叠/平面/过孔可制造 | **中–高（限条件）** | Freerouting（CLI/REST/MCP + `-drc`）· EasyEDA `autoRouting/startAutoRouting` + `pcb_Drc` · KiCadRoutingTools / Trouting · `kicad-cli pcb drc` + `gerber diff` | 规则补全（DSN 丢失的 `.kicad_dru/.kicad_pro` 规则、阻抗/差分对/等长的事后校验）+ 布通率/违规**门禁阈值** + 失败返工策略（改布局再布） | 实测：1.2 s 出 SES，但 **3 unrouted + 77 violations**、`required 0.000 mm` → 引擎能跑，质量要门禁。差分对参数在两侧 API 里都不存在 |
| **L5 指标闭环复验** | 压降/纹波/分压/时序等指标自动比对，失败能定位到改动 | **低–中** | ngspice（`-b`）+ PySpice（CFFI ↔ shared lib）· AnalogCoder 的反馈闭环范式 · `kicad-cli` DRC/ERC 作几何-电气联合门禁 | **指标 → 测试台编译器**（`.meas` 化）、器件模型库、寄生反算（线长/回路面积→R/L）、收敛与容差判据、结果回写设计对象 | 仿真本身成熟；缺的是"从设计对象自动生成可判定测试台"和"PCB 寄生回流"。学术工作在电路级验证过闭环（AnalogCoder），PCB 级无公开先例 |

**一句话**：**L1/L2 今天就能做到高；L4 在"中低速、≤4 层、无阻抗约束"的前提下已经可自动闭环（但要门禁）；L3 是短板；L5 只能做 3–5 个指标的窄闭环。**

---

## 6. 「必须自研」vs「可复用现成」

### 6.1 必须自研（没有现成实现，或现成的不可控）

| # | 自研件 | 为什么不能靠现成 | 最小可行版本 |
|---|---|---|---|
| 1 | **布局约束模型** | `autoLayout()` 零参数、KiCad autoplace 只有飞线、pyplacer 只有板框+courtyard。连接器贴边/去耦就近/功率分区/返修间隙**没有任何库替你表达** | 一个 `PlacementConstraint` 集合 + 在 SA 里作为硬约束/罚项；先做 5 条：连接器边沿与朝向、去耦电容到电源引脚 ≤X mm、功率器件分区、极性朝向一致率、禁布区 |
| 2 | **布局质量评估器** | HPWL 无库（自己 20 行）；热/可装配性无库 | HPWL + 重叠 + 越界 + 拥塞 + **"布一次看布通率"** 五项打分；输出可比数值，供搜索与回归 |
| 3 | **布线门禁与返工策略** | 布线器只报"完成/未完成"，阈值与返工是你的产品逻辑 | `unrouted==0 && clearance_violations==0 && drc.errors==0` 才算过；不过就按"违规热点 → 放宽/移动/改层"生成下一轮布局约束 |
| 4 | **规则补全层**（DSN 丢失项） | DSN 不带 min track width / copper-to-edge / hole clearance / 差分对 / 阻抗；KiCad 的 `.kicad_dru` 只能部分翻译 | 显式生成 `.kicad_dru` + `.kicad_pro` 并在调用时一起传；或改走 `kicad_pcb` 直读的布线器（Trouting/KiCadRoutingTools） |
| 5 | **器件能力库**（pin mux / 电平 / 电源树） | 无通用库；数据在半结构化手册里 | 表驱动：pin→功能集、Vih/Vol/驱动能力、rail 需求；配 20–30 条规则（开漏需上拉、5V→3.3V 需电平转换、电源引脚必须有去耦） |
| 6 | **指标 → 测试台编译器** | 仿真器齐全，但"从设计对象生成 `.meas` 判据"没有现成物 | 模板化：分压/压降/RC 延时/纹波四类 testbench 模板 + 参数注入 + 阈值断言 |
| 7 | **与 EDA 的双向同步** | `eprj3` 是 append-only + `ticket` 逻辑时钟，`ticket` 撞车要靠 `client` 字典序判优（本项目已实证，见 `research/03` Q4） | 生成侧维护自己的 `ticket` 单调序列 + 只追加；读回时按 `(id, ticket, client)` 合并 |

### 6.2 可复用现成（不要重写）

| # | 复用件 | 用法 | 备注 |
|---|---|---|---|
| 1 | **Freerouting** | 布线引擎 + `-drc` 判定 + `POST /v1/autoroute` 服务化 + MCP 给 Agent | 需 JRE 25；三个请求头必须齐（见 1.1） |
| 2 | **EasyEDA Pro 扩展 API + `easyeda-pro` CLI** | `autoRouting/startAutoRouting/autoLayout/importChanges/pcb_Drc/ManufactureData`；CLI 负责无人值守 | **必须桌面版**；BETA；900 s 上限；用作业模型 |
| 3 | **`kicad-cli`** | ERC / DRC(JSON) / Gerber / ODB++ / IPC-2581 / `gerber diff` 回归 / `fp upgrade` 吃 `.epro` | 无 headless 布局布线 |
| 4 | **ngspice + PySpice** | 指标复验；PySpice 走共享库，Windows 需 ngspice DLL | 先做 DC/`.op`，再做 `.tran`+`.meas` |
| 5 | **pyplacer / CadMust-Neo** | 当 SA 骨架读代码（成本函数、合法化、多起点），把 6.1#1/#2 插进去 | pyplacer 需 numpy；CadMust-Neo 零依赖、KiCad 9 插件 |
| 6 | **Trouting / KiCadRoutingTools** | 若走 KiCad 路线，这两个比 DSN 往返更懂规则，且 Trouting 自带"移动建议" | Trouting MIT，2 层+铺铜板最合适 |
| 7 | **atopile Check 框架** | 规则即代码的范式（编译期检查） | 借范式，不必借工具链 |
| 8 | **tscircuit `@tscircuit/dsnts` / circuit-json** | 需要 DSN 类型化读写或 JSON 中间表示时可借 | 另一条生态轨道 |
| 9 | **`pygerber`** | 把 Gerber 渲成 PNG 做"人/多模态复核" | DRC 过了≠层叠对 |

---

## 7. 未确认清单（不要当结论用）

| # | 待确认项 | 现状 | 怎么验证 |
|---|---|---|---|
| 1 | `tsci export` 支持哪些格式（能否无头出 Gerber） | 官方只写 web 导出路径〔未确认〕 | 装 `tscircuit` CLI 后 `tsci export --help`；或跑 `tsci build` 看 `dist/` |
| 2 | TopoR 是否有 CLI/批处理/脚本 API | 官方文档只见 GUI 与文件往返〔未确认〕 | 装试用版查安装目录是否有 CLI/COM/脚本接口 |
| 3 | Flux / JITX / Quilter 是否开放 API | 未见公开文档〔未确认〕 | 询价时直接问 API/CI 集成 |
| 4 | Quilter 99.4% 布通率 | 来源是 pyplacer README 的第三方复现，非 Quilter 官方 benchmark〔未确认口径〕 | 用同一块板自行复测 |
| 5 | EasyEDA `autoRouting` 的实际布通率/耗时 | 官方只给"1000 元件 20 min / ≥90% / ≤10 DRC"〔文档〕 | 需装桌面版 v4.1.70+，`invoke` 跑同一块板对比 Freerouting |
| 6 | EasyEDA `autoLayout()` 的目标函数 | 零参数、未公开〔未确认〕 | 同一板多次调用看是否确定性；对比 HPWL 改善 |
| 7 | KiCad `Auto-Place Footprints` 的算法细节 | 官方只说"minimize ratsnest"〔文档〕 | 读 KiCad 源码 `autoplace` 相关实现 |
| 8 | SKiDL 在本机的可安装性 | `pip install skidl` 在 py3.8-32bit 上 `IndexError` 失败〔实测〕 | 换 64-bit Python 3.10+ 复测 |
| 9 | 本机 EasyEDA Pro / KiCad 均未安装 | 因此 1.2/1.4 全部为文档结论 | 装客户端后按本文命令复跑 |

---

## 附：本次实测命令清单（可复现）

```bash
# 环境准备（Windows / MSYS Bash）
winget install --id EclipseAdoptium.Temurin.25.JRE --accept-source-agreements --accept-package-agreements --silent
J25="C:/Program Files/Eclipse Adoptium/jre-25.0.5.10002-hotspot/bin/java.exe"

# Freerouting（Maven 取包，GitHub raw 需 --ssl-no-revoke）
curl --ssl-no-revoke -sSL -o freerouting.jar \
  "https://repo1.maven.org/maven2/app/freerouting/freerouting/2.6.0/freerouting-2.6.0-executable.jar"
curl --ssl-no-revoke -sSL -o board.dsn \
  "https://raw.githubusercontent.com/freerouting/freerouting/master/fixtures/Issue313-FastTest.dsn"

# 1) 布线
"$J25" -jar freerouting.jar -de board.dsn -do board.ses \
  --gui.enabled=false --logging.file.enabled=false --router.autorouter.max_passes=5
# 2) DRC 报告
"$J25" -jar freerouting.jar -de board.dsn -do board2.ses -drc drc.json --gui.enabled=false
# 3) REST API
"$J25" -jar freerouting.jar --gui.enabled=false --api_server.enabled=true \
  --api_server.authentication.enabled=false --api_server.endpoints=http://127.0.0.1:37864
curl -s http://127.0.0.1:37864/v1/system/status

# 4) 布局原型（需要 numpy；本机用 3.12 运行时）
PY="C:/Users/L/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe"
curl --ssl-no-revoke -sSL -o pyplacer.zip \
  "https://codeload.github.com/ajokela/pyplacer/zip/refs/heads/main"
py -c "import zipfile;zipfile.ZipFile('pyplacer.zip').extractall('.')"
"$PY" pp/pyplacer-main/run.py board.kicad_pcb board_placed.kicad_pcb --iterations 600 --seed 42
```

> 说明：`POST /v1/autoroute` 的最小可用请求头 = `Content-Type` + `Freerouting-Environment-Host: <Tool>/<Ver>` + `Freerouting-Profile-ID: <RFC4122 UUID>`；缺 UUID 会 500。
