# 原理图验收记录 · Schematic validation

| 工程 / Design | 器件 / Parts | 网络 / Nets | 连接 / Connected | 明确不用 / Unused | ERC 错误 / 警告 | 重开 / Reopen |
|---|---:|---:|---:|---:|---:|---|
| STM32F103C8T6 | 12 | 6 | 37 | 35 | 0 / 0 | 匹配 |
| SN65HVD230DR | 4 | 6 | 15 | 1 | 0 / 0 | 匹配 |
| RC low-pass | 4 | 3 | 8 | 0 | 0 / 0 | 匹配 |

[STM32 复现实验](examples/stm32-swd/verify.mjs) 使用脱敏的器件规格、位号、引脚和两份网表。总引脚数包括外围器件。检查器分别将编译输出与保存、重开网表双向比较。故意交换 SWDIO 和 SWCLK 的输入只在内存中构造。公开数据不能单独证明回执的来源。完整模型响应、用户目录、工程标识和厂商手册未打包。

CAN 中间节点实验排除了工作电压不相容的候选，首次研究失败后由人工辅助修正。没有实测 CAN 通信。RC 首两批在写入前受阻，宿主提供候选计算值后第三批通过。固定 100 Ω 源阻、1 MΩ 负载，理想直流增益约 0.9900。159.17 Hz 是计算结果。既有经验导入空知识目录后，固定需求复用 0 请求且接线一致。

These were separate real schematic runs. The public examples replay sanitized connections or use synthetic test cases. They do not create live boards. The CAN run needed assistance. The RC result is calculated. No claim is made about physical performance, general device selection or PCB completion for these examples.

Source regression · 655 passed, 0 failed, 1 skipped due to symlink permissions. The development tree has 282 known TypeScript diagnostics. Desktop 0.5.0 uses core 051b45e. The research CLI includes 4e2e4ed.
