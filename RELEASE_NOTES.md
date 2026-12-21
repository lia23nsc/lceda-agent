# LCEDA Agent · First preview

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
