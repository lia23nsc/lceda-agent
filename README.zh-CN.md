![LCEDA Agent](assets/banner.svg)

[English](README.md) · 简体中文 · 独立社区项目 · Windows x64 技术预览

# LCEDA Agent

[Beta 2 · 研究 CLI 统一模型配置指南](docs/development/MODEL_PROFILES.md) · Windows 下载仍为 Beta 1。

[下载桌面预览版 · Windows x64](https://github.com/lia23nsc/lceda-agent/releases/tag/v0.5.0-beta.1) · [查看验收记录](VALIDATION.md)

**把 STM32 的 SWDIO 和 SWCLK 接反，Agent 能发现吗？**

LCEDA Agent 根据器件资料和设计约束检查模型给出的原理图，在嘉立创 EDA 中执行受限设计，再核对保存和重开后的网表。下面的实验来自一块 STM32F103C8T6 最小系统的原理图。

```powershell
node examples/stm32-swd/verify.mjs
```

在源码根目录使用 Node.js 24.21.0。无需模型、API Key 或 EDA。程序先编译[实际接线与脱敏网表](examples/stm32-swd/design.json)，再在内存里对调 J3 的第 3 和第 4 脚。

```text
PASS  12 components | 6 nets | 37 connected | 35 unused | saved and reopened match
PASS  J3 SWDIO / SWCLK swap rejected
```

| 真实原理图 | 结果 |
|---|---|
| 供电与启动 | 外部 3.3 V、内部 HSI、Flash 启动、BOOT0 下拉 |
| SWD 调试接口 | J3 依次为参考电压、地、SWDIO、SWCLK |
| 纠错 | 前两批规划被拦截，第三批第 3 次提交合格。共 11 次 Qwen Plus 请求 |
| 保存后复验 | ERC 0 错误、0 警告。6 条网络逐脚一致 |

交换引脚是特意构造的反例。实际开发中遇到的问题包括 VBAT 漏接和多余的复位电阻。离线实验不会创建新工程。

## 三组验收案例

下载源码并解压，安装 Node.js 24.21.0。在根目录打开 PowerShell，依次执行以下命令。三项均不需要付费 API。

| 目标 | 命令 | 预期结果 |
|---|---|---|
| STM32 重开与错接检测 | `node examples/stm32-swd/verify.mjs` | 两行 PASS，错接被拒绝 |
| CAN 收发器工作条件与极性 | `node --test tests/research-can-live.test.ts` | 6 项通过，涵盖供电范围与极性反接 |
| 本地知识复用与 RC 规则 | `node --test tests/research-memory.test.ts` | 5 项通过，拦截失效缓存、错误参数和悬空回路 |

## 在嘉立创 EDA 中创建原理图

打开并登录嘉立创 EDA 专业版，完整解压 Windows x64 桌面包，运行 `LCEDA Agent.exe`。在「模型与环境」检查登录及模型状态。可用本机 Ollama，或配置云端模型。未检测到 EDA 时，将 `LCEDA_CLI` 设为客户端可执行文件的完整路径后重启。

选择「STM32 最小系统」，保留预填需求以启用 DS5319 Rev 20 专项检查。点击「规划方案」，确认器件和连接后再创建独立工程。修改预填文本会转入通用规划。模型可能失败，真实验收使用 Qwen Plus，未证明其他模型可稳定复现。

EDA 可能同步工程。云端模型会接收设计信息并可能计费。请在验收结束前保留任务窗口。此案例仅验收到原理图，PCB、上电、下载和调试均待验证。

## 从器件研究到复用

- **CAN**　按工作电压筛选收发器，核对真实封装和引脚。首次研究需人工协助，修正后完成 SN65HVD230DR 原理图复验。
- **RC**　10 kΩ 与 100 nF 在给定源阻和负载下的计算截止频率为 159.17 Hz。导入合格回执后，同一实验可复用接线，模型请求为 0。未测量实物。
- **版本范围**　七天精确查询缓存、经验复用和供电余量复算属于研究 CLI。桌面 0.5.0 保留已验收核心，可复核既有 SHT40、CAN 和与门回执。

[实测记录](VALIDATION.md) · [知识库说明](docs/development/LOCAL-KNOWLEDGE.md) · [版本说明](RELEASE_NOTES.md) · [桌面构建](desktop/README.md) · [贡献](CONTRIBUTING.md) · [安全](SECURITY.md)

自有代码与文档采用 [Apache-2.0](LICENSE)。EasyEDA Format Skill 保留 [MIT 许可](vendor/easyeda-format-skill-main/LICENSE)。第三方材料适用各自授权。

#嘉立创EDA AI生态热身赛
