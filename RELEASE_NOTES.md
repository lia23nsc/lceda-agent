## v0.5.0-beta.2 · 统一模型接入内核 / Named model profiles

### 受控 Beta 反馈

Windows 客户端新增本地反馈记录和“导出脱敏诊断包”。两者都由用户主动触发，不启用自动遥测或后台上传。诊断包保留错误阶段、计数和版本信息，过滤凭据、路径、工程内容、需求原文和模型响应。详见 [受控 Beta 反馈说明](docs/development/BETA_FEEDBACK.md)。

[配置指南与 JSON 示例](https://github.com/lia23nsc/lceda-agent/blob/v0.5.0-beta.2/docs/development/MODEL_PROFILES.md) · [Windows 桌面端仍为 Beta 1](https://github.com/lia23nsc/lceda-agent/releases/tag/v0.5.0-beta.1)

本版发布内核和研究 CLI。下载下方 Source code，使用 Node.js 24 运行。六个研究与验收入口共用模型选择逻辑，支持 DeepSeek、通义、OpenAI、Ollama 和自定义兼容端点。可为同一厂商配置多个账号，密钥通过环境变量引用。

- 用 `WISH_PROFILES_FILE` 指向工程外可信配置，以 `WISH_PROVIDER=profile:lab` 选择账号。显式配置出错会停止，未指定时仍可能自动选择云端模型并产生费用。
- 迁移旧版 compatible 配置时须显式设置 `WISH_MODEL`。桌面源码构建清单已更新，图形化账号管理尚未接入。
- 离线验证 659 项通过，0 失败，1 项因符号链接权限跳过。未执行真实厂商请求或 EDA 验收。

This source release adds per-account routing for OpenAI-compatible Chat Completions across six research and acceptance entry points. Select a trusted profile explicitly to avoid automatic cloud selection. Legacy compatible endpoints now require `WISH_MODEL`. Routing was tested offline with simulated requests. No new Windows binary or desktop profile editor is included.

```sh
node --test tests/model-profiles.test.ts tests/provider-selection.test.ts tests/typec-input.test.ts tests/research-propose.test.ts
```

## v0.5.0-beta.1 · First preview

[中文入门](README.zh-CN.md) · [English](README.md) · [Validation](VALIDATION.md)

用 STM32F103C8T6 的真实原理图记录测试 SWD 接线错误，检查 CAN 收发器供电与极性，复核固定 RC 实验的经验复用。桌面提供专项原理图入口、模型选择、工程记录与重开核对。

Try the offline STM32 wiring challenge, CAN operating-range tests and RC knowledge checks. The research CLI includes local caching and verified design reuse. These research additions are not bundled into Desktop 0.5.0.

## Desktop 0.5.0 · Windows x64

完整解压后启动。未签名，请核对来源与摘要。关闭旧版，先备份本机任务记录。模型和 EDA 需单独安装。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\LCEDA-Desktop-0.5.0-win-x64.zip
```

```text
F8D05C57ADCBBE13542E794763E99F4E7BDCDB38A10171A109C55DA026C2DFC4
```

This digest identifies the tested portable archive. Rebuilt ZIP files may differ in timestamps. Review all hardware before fabrication.
