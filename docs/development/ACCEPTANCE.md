# 验收标准与执行命令

一张卡完成需要可复查的测试结果。真实工程、网络请求与付费 API 仅适用于已经获得对应授权的实测。离线替身不计真实通过。

<a id="local"></a>
## 本地执行

基线为运行代码 `063dffe`。2026-12-14 在隔离副本复核，Node v24.21.0、TypeScript 5.9.3、@types/node 22.20.8。`npm test` 得到 **416 通过，0 失败**。`npm run typecheck` 退出 2，有 **260 条 TS 诊断**，包括 `src/agent/loop.ts` 和 `src/tools/eda-route.ts` 中的既有问题。每条新增诊断都要定位。

1. Windows PowerShell 进入仓库根。查看当前提交和工作区。运行卡片定向测试前先添加该卡要求的反例，记录失败原因。
2. 修改前后分别在相同环境执行全量测试、类型检查和差异检查。项目的某些测试在当前目录生成 `test-*`，建议用下方临时副本。不得将这些目录加入 Git。
3. 比较诊断时按**路径、TS 编号、信息及出现次数**匹配，忽略纯行列偏移。检查每个新增项，即使总数下降也要处理。缺编译器、缺类型包、命令调用失败不能算通过。工作区当前基线优先于历史数字。
4. 回归必须全部通过，测试数随新案例增加。既有功能变化需要对应任务卡的明确依据。`git diff --check` 只查已跟踪改动，新增文件显式暂存后再查 `git diff --cached --check` 并审阅暂存清单。

```powershell
Set-Location -LiteralPath 'E:\DeepSeek Harness\agent搭建'
git status --short --branch
git log -1 --oneline
node --version
git diff --check
```

以下命令分别在开工前、收尾时执行，复制已保存的工作树，包括新写但尚未提交的测试。若已有相同开发依赖，可把 `node_modules` 一并复制。缺失时只在临时目录安装匹配版本。没有安装条件时仍执行能完成的检查并记录缺口。

```powershell
$repo = 'E:\DeepSeek Harness\agent搭建'
$check = Join-Path ([IO.Path]::GetTempPath()) ('wish-check-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $check | Out-Null
foreach ($name in 'src','tests','scripts','package.json','tsconfig.json','library','examples','rules','prices','ui','parts','vendor','node_modules') {
    $from = Join-Path $repo $name
    if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from -Destination $check -Recurse }
}
Push-Location -LiteralPath $check
try {
    if (!(Test-Path 'node_modules\.bin\tsc.cmd') -or !(Test-Path 'node_modules\@types\node')) {
        npm install --no-save --package-lock=false --ignore-scripts typescript@5.9.3 '@types/node@22.20.8'
        if ($LASTEXITCODE -ne 0) { Write-Warning '依赖安装失败，须单独报告类型检查环境' }
    }
    npm test 2>&1 | Tee-Object -FilePath tests.log
    $testExit = $LASTEXITCODE
    npm run typecheck -- --pretty false 2>&1 | Set-Content types.log -Encoding utf8
    $typeExit = $LASTEXITCODE
    $errors = @(Get-Content types.log | Where-Object { $_ -match 'error TS\d+:' } |
        ForEach-Object { $_ -replace '\(\d+,\d+\): error TS', ': error TS' } | Sort-Object)
    Set-Content -LiteralPath diagnostics.txt -Value $errors -Encoding utf8
    "路径 $check   测试退出 $testExit   类型退出 $typeExit   诊断 $($errors.Count)"
} finally {
    Pop-Location
}
```

第一次运行后在同一 PowerShell 窗口记下 `$before = $check`，第二次运行后比较。`=>` 表示新增。对新增位置查看 `types.log` 原文。

```powershell
Compare-Object -ReferenceObject @(Get-Content (Join-Path $before 'diagnostics.txt')) -DifferenceObject @(Get-Content (Join-Path $check 'diagnostics.txt'))
git diff --check
```

<a id="baseline"></a>
## 已复现的起点

在 `063dffe` 的隔离副本上，P0-01 的定向命令得到 43 项通过。旧测试里有一项要求给出「可接受」建议。接手时先补反例，不能用现有绿灯代替修复证明。以下是用纯函数和合成回执得到的结果，未调用 EDA。

| 任务 | 输入 | 修复前观察 |
|---|---|---|
| P0-01 | 分别传入 1、3、5、6 和未知飞线数 | 进度仍建议少量飞线时继续导出，`judgeGate` 对正数拒绝为 `RATLINES`，未知为 `RATLINES_UNAVAILABLE` |
| P0-02 | 剩 3 条飞线后丝印成功 | 进度同时包含「已布线」和「布线未完成」，丝印记录消失 |
| P0-03 | 用已注册 `eda_fab` 输入结构校验 `{formats:["gerber","bad"]}` | `validateInput` 返回空错误列表 |
| P0-04 | 模拟无文件信息的成功导出，之后布局失败 | 摘要仍写三类制造文件均已导出 |

<a id="cases"></a>
## 必测场景

| ID | 正例 | 反例及必须观察的结果 | 责任卡 |
|---|---|---|---|
| A01 | 0 条飞线可建议复核 | 1、5、6 条或未知时不建议强制交付 | P0-01 |
| A02 | `complete=true` 且数量 0 | 读数失败、字符串、负数、矛盾状态、先布线再铺铜均不制造假成功 | P0-02 |
| A03 | 有效嵌套字段及兼容输入 | 非法项、额外禁止字段、继承的必填字段被拦截，handler 调用为 0 | P0-03 |
| A04 | 有效包后只查询 | 缺种类、门槛失败、后续写入失败、最近一次导出失败均使旧包不可交付 | P0-04 |
| A05 | 同一测试集跨模块复验 | 失败、跳过原有断言或引入类型错误不通过 | P0-05 |
| A06 | 初始化及 JSON 保存重开 | 未知版本、损坏状态、已有字段被覆盖必须被发现 | P1-01 |
| A07 | 合法动作登记 | 无前证、重复登记、过期版本或超预算时无新写入 | P1-02 |
| A08 | 表中每一条迁移均有正例 | 每阶段删一个关键字段仍回 `ok:true`，均不得推进 | P1-03 |
| A09 | 位号变化与引脚重排仍符合角色关系 | 漏地脚、反极性、重复引脚、越级调用、任意路径和 `force` 均在执行前拒绝 | P1-04 |
| A10 | 正常轨迹为 15 个工具步骤和 1 个本地步骤 | 模拟写前、写后中断和重开，不重复外部写入 | P1-05 |
| A11 | 两入口的动作序列、约束和失败原因一致 | 其他目标与固定开关混用、原生多调用或文本提前结束均不能修改错误工程 | P1-06 |
| A12 | 三轮独立工程及完整制造包 | 文件等长篡改、跨目录、工程复用、跨模型续验、三轮同样接反也必须失败 | P1-07 |

所有假工具需记录实际调用和顺序。凡涉及执行权限，拒绝时断言**没有调到下游写工具**。不能只匹配一条提示文字。至少保留一个独立构造的合格四网样本以及一份故意交换输出脚号的样本。

<a id="files"></a>
## 制造包复核

- 必须保留 [E4](ENGINEERING_RULES.md#e4) 的所有门槛。正式路径只读本轮 `build/fab` 内三种互异的常规文件。将目录和文件解析为真实路径，校验解析前后均在本轮工程内，拒绝路径逃逸、目录冒充文件和符号链接越界。
- `gerber`、`bom`、`pickplace` 分别核实字节数为正且与回执相符。以文件实际内容计算 SHA-256，存为 64 位小写十六进制。首次复核时建立基准，重验时逐项复算并对比。仅有文件名、字节数或日志中的截断对象不够。
- 实测逐轮额外人工或独立工具打开 Gerber 压缩包，记录板框和钻孔条目。检查 BOM 汇总四件且两个同料号电阻均计入，贴片坐标能对应相关位号，任何未纳入的器件须解释。若有缺失或无法核实，标记批次待复核，不能把文件存在当作内容验证。
- 以上只能支持软件检查结论。没有实物打样、电气测试证据时不得声称已经上电验证。

<a id="live"></a>
## M2 实测与续验

**只在 P1-07 离线测试通过且具备真实运行授权后执行。** 需要已登录的嘉立创、可用 CLI 和指定模型配置。以下为 v1 的目标命令，M1 不执行。第一条是单轮用户入口，第二条创建正式三轮批次。单轮不拼入三轮结果。

```powershell
Set-Location -LiteralPath 'E:\DeepSeek Harness\agent搭建'
$root = Join-Path 'E:\Codex_project\typec-acceptance' ([guid]::NewGuid().ToString('N'))
node src/cli.ts agent typec-reference (Join-Path $root 'single') --reference-parts --require-fab
node scripts/e2e-typec-agent.ts (Join-Path $root 'batch') --reference-parts
```

1. 固定提交、工作流版本、目标、模型配置和工具模式，每个工程新建，三个 UUID 必须互不相同。每轮有完整起止记录、动作顺序、`DONE` 快照、当前版本核验及可复核文件，均无人工改图。
2. 按 [E3](ENGINEERING_RULES.md#e3) 独立逐轮核验，再比对角色、料号和端点指纹。三轮必须连续通过，失败样本保留，失败后重新开批。不能用单轮成功替换同批失败。
3. `--resume-root=<批次绝对路径>` 仅跳过同配置、相同任务版本、成功结束并重新核验通过的轮次，后续目录必须尚未创建。已有失败目录、损坏快照、配置变化或缺少证据时拒绝合并。旧三轮记录仅作历史基线。
4. P3 自由选型单独开题。需求、提示和错误反馈不能预埋答案料号。允许不同合格料号，比较功能和实际引脚关系，记录差异。P6 在不同 API 或推理配置下分别统计。三轮样本不能推断长期可靠性。

## 交付记录

每卡记录任务号、起始提交、只改了哪些文件、最小复现、定向与全量测试结果、类型新增项、未验证项、当前阻塞原因和下一张卡。每轮在线验收另列配置标识、匿名工程标识、模型与工具计数、时间、首次与最终成功数、失败样本、文件验证摘要及人工介入次数。密钥、原始工程文件、运行日志和制造文件留在测试目录。

## M1 文档核对

核对本目录每条相对链接和锚点、12 张卡的依赖与用例覆盖、类型示例和两个 JSON 样例、所有现存源码路径与测试命令，以及正常轨迹的步骤数与版本号。检查 Git 差异只包含文档。文档核对不代表 P0 或 P1 已完成。
