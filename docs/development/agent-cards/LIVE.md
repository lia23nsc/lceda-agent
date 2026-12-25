# 实机输入与故障处置

[返回队列](README.md) · 只在领取实机卡并具备对应授权时读取。本文是操作计划。每个代码块单独运行，核对退出码和阶段回执后才做下一项。不得批量串接自动重试。所有相对路径从主仓根目录解析，仓外输入仅在原开发机存在。

<a id="session"></a>
## 运行前

- 一次只有一个执行者持有 EDA。用 `cliSession().list()` 在进程内记录原会话集合，禁止输出用户名与原始 ID。只打开全新空窗后调用 `projectWindow`。遇到旧会话、状态未知、用户切换或关窗失败，停止下一步实机，保留现场。核对每个阶段的 open、closed、当前工程所有权和退出前后会话集合。只关闭本次新建且仍归属正确的窗口。
- 写前核实当前任务、输入版本、原始文件、实测工程、活动页、已执行动作及目标输出目录。禁止使用尚未核对状态的旧工程。停止后读 stopped 或报告内 issues，先查最后一个 intent 和对应实际回执，禁止删除重跑。输出根目录与报告文件均须是全新路径。
- 以下命令使用 PowerShell。`$batch` 仅用于同一批次的文件命名。恢复时从原始记录取真实目录，不得重新生成标识来规避旧意图。

```powershell
$root = (Resolve-Path -LiteralPath '..').Path
$batch = [guid]::NewGuid().ToString('N')
$factory = Join-Path $root 'agent-16-fab-evidence'
$conditions = Join-Path $root 'agent-11-system/request.json'
$mechanical = Join-Path $root 'agent-18-board.json'
$goal = '设计一块外部 3.3 V 供电的温湿度采集板，采用 I2C，保留 SWD 调试和复位接口。'
```

<a id="recover"></a>
## 21B · 拟议命令，待入口与测试实现后方可用

本地六层原始记录只能用于当前测试副本。inspect 新建独立审计目录。resume 必须读取同一份审计、重新取得独占权并重验实际状态。两者不可在同一命令中连跑。若没有足够证据还原目标或无法证明身份，停止，不用截图补齐。

```powershell
$probe6 = Join-Path $root 'agent-19-stack-probe-01'
$export6 = Join-Path $root 'agent-19-stack-export-01'
$req6 = Join-Path $root 'agent-19-stack-request.json'
$copy6 = Join-Path $root 'agent-19-stack-copy-01'
$pcb6 = Join-Path $root 'agent-21-board-01/pcb'
$audit6 = Join-Path $root "agent-21-inspect-$batch"
node scripts/pcb-stack-recover.ts inspect $probe6 $export6 $req6 $factory $copy6 $pcb6 $audit6
```

仅当 [21B-3](21B.md#21b-3) 已实现、检查结果属于两种受支持的恢复状态且已确认关窗时，才进入恢复。现场变化或局部残留时此命令必须拒绝。

```powershell
node scripts/pcb-stack-recover.ts resume $probe6 $export6 $req6 $factory $copy6 $pcb6 $audit6
```

<a id="stack"></a>
## 22 · 已有八层空板命令

先通过 22-1。输入原厂快照须包含 public-factory.yml、impedance.html、capabilities.html 和 via-covering.html。`collect` 的输出是原空板和原包，尚无核准副本。要求新目录均未占用。

```powershell
$request = Join-Path $root 'agent-22-stack-request.json'
$probe = Join-Path $root "agent-22-stack-probe-$batch"
$exportDir = Join-Path $root "agent-22-stack-export-$batch"
$template = Join-Path $root "agent-22-stack-template-$batch"
$copy = Join-Path $root "agent-22-stack-copy-$batch"
node scripts/pcb-stack-template.ts collect $request $factory $probe $exportDir
```

检查 count-only、两次读取、原包 original.epro2、导出成功和窗口关闭。准备阶段离线运行。

```powershell
node scripts/pcb-stack-template.ts prepare $probe $exportDir $request $factory $template
```

在导入前检查原包和准备包摘要。导入命令从来源重新准备包，不能把准备包路径当作参数。完成后对比 template 目录的 summary.json 与 copy 目录的 template.json 中 sha256、originalSha256、sourceSha256、profile 和 bytes，核对 verification、saved、reopened、关窗回执与实际物理顺序。以下只执行一次。

```powershell
node scripts/pcb-stack-import.ts $probe $exportDir $request $factory $copy
```

21B-4 若只能另起六层新工程，使用已有六层 probe6、export6、req6 和 factory，重新指定从未使用的 copy 目录。只需导入新副本并核对原包和保存重开，不重新写原始空板。24-2 对照组同理，沿用八层来源并换独立空板副本。

<a id="system"></a>
## 23 与 24 · 已有主入口

先确认当前 `$probe / $exportDir / $request / $factory / $copy` 成套对应同一轮未用副本。第 21 轮另起新批时将前三项换为六层来源，copy 必须是新导入的六层副本。第 23 轮使用八层。保留机械 v4 的 top 优先、板框 1600 × 1200 mil、间距 20 mil、边距 40 mil、去耦上限 5 mm、热距下限 10 mm，勿把布线规则塞回机械输入。

按 [MODEL_PROFILES](../MODEL_PROFILES.md) 显式选择已有配置。不得打印或写入密钥。下例沿用第 21 轮的百炼路由，仅在该配置实际可用时使用。规划基准与整板命令按对应任务分别运行。

```powershell
$env:WISH_PROVIDER = 'qwen'
$env:WISH_MODEL = 'deepseek-v4.1-flash'
$env:WISH_TOOL_MODE = 'native'
node scripts/benchmark-model.ts
```

整板只在业务卡要求时发起。Qwen 对照使用独立的新任务和副本，模型改为 `qwen-plus`。记录新目录和报告，原材料与 CLI 输出均留本机。

```powershell
$attempt = [guid]::NewGuid().ToString('N')
$out = Join-Path $root "agent-board-$attempt"
$report = Join-Path $root "agent-report-$attempt.json"
$errors = Join-Path $root "agent-errors-$attempt.log"
foreach ($path in @($out,$report,$errors)) { if (Test-Path -LiteralPath $path) { throw '已有验收产物' } }
node scripts/pcb-stack-system.ts $probe $exportDir $request $factory $copy $goal --online --system $conditions --draw $out --pcb $mechanical 1> $report 2> $errors
$runExit = $LASTEXITCODE
```

仅当退出码为 0、最终状态为 `PCB_FABRICATION_FILES_VERIFIED`、[制造清单](RULES.md#fab)逐项一致且会话清理确认，才计本次通过。空报告、写入不明或关闭未核实均保留错误文件，禁止重发命令。不得把未打样结果报告为实板通过。

<a id="future"></a>
## 25–30 · 拟议 CLI 路径

以下是后续卡的接口约定，目前不存在。占位参数取该任务已核准的真实输入，不能照抄采集板或使用历史答案。`--architecture` 对应 [TaskV1](25.md#contract)，只允许从宿主受信索引取 sourceSetId。主入口参数校验应拒绝多种模式共存。

| 解锁卡 | 预期调用 | 最高可报告阶段 |
| --- | --- | --- |
| 25-3 | `node src/cli.ts agent research "需求" --online --architecture <task>` | 架构可复核，无工程写入 |
| 27-4 | 在上一命令末尾增加 `--netlist` 或 `--draw <newDir>` 之一 | 完成编译或原理图保存重开 |
| 28-7 | `node scripts/pcb-stack-system.ts <probe> <export> <request> <factory> <copy> "需求" --online --architecture <task> --draw <newDir> --pcb <mechanical>` | 由同面差分整板真实回执决定 |
| 29-4、30-3 | 复用上一行，以已核实的受控换面和重布规则决定分支，不加跳过验证开关 | 逐项报告真实完成范围 |

若没有程序可读的受信资料索引，仅可运行合成夹具，不能凭本地任意目录提升信任或用预置答案宣称通过。
