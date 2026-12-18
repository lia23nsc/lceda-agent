# 电源板需求、复用和布线规则

## 离线机械、供电和去耦检查

运行 `node src/cli.ts agent power-review <已验收目录> [规则.json]`。提供文件时仅检查文件列出的规则。下面是故意设置 90° 朝向冲突的回归样例，所有尺寸和阈值仅供测试，不可作为生产参数。

```json
{
  "connectors": [
    {"ref":"J1","device":"USB-TYPE-C-009","footprint":"TYPE-C-SMD_TYPE-C-6P","side":"T","rotation":90,"edge":"top","faceMm":3,"minOverhangMm":0,"maxOverhangMm":1,"openingMm":10}
  ],
  "rails": [{"net":"VBUS_5V","minMil":10},{"net":"3V3","minMil":8},{"net":"GND","minMil":12}],
  "capacitors": [
    {"supply":"VBUS_5V","ground":"GND","powerPins":["U1.3","C1.1"],"returnPins":["U1.1","C1.2"],"maxMm":4},
    {"supply":"3V3","ground":"GND","powerPins":["U1.2","C2.1"],"returnPins":["U1.1","C2.2"],"maxMm":4}
  ]
}
```

- 机械规则需按实际封装图和装配图填写。指定贴片表面别 T/B 和旋转角，以及该角度对应的板边 top/bottom/left/right。faceMm 从贴片中心沿板边外法线量到插接面，减去中心至板边距离得到突出量，向外为正。openingMm 为以中心为对称轴的开口总宽。只检查矩形板边两端余量，不覆盖偏心开口、邻件或外壳碰撞。
- 供电和地分别按网络比较实测最窄线段与设计下限。需根据具体电流、铜厚、层和允许温升提供下限。未分析铺铜、过孔载流能力和回流连续性。
- 每对引脚按芯片、电容顺序填写。分别检查供电和地网络及同层焊盘中心距。距离为平面直线距离，不代表铜线长度或回路面积。
- 不提供文件时，默认 Type-C 规则只报告测量值。缺失阈值用 null 表示，缺证据或阈值返回 unknown，超限返回 fail。pass 仅适用于该项几何检查。命令退出码表示报告是否成功生成，不能替代制造验收。
- 仅新版本启用直出检查的官方布线回执采集铜线和引脚数据。过大时舍弃新增证据以保留原回执。旧档案无法补算。规则内核可独立调用，命令入口仍要求 Type-C 自动选型工程。

## 使用方式

在仓库根目录运行以下命令。示例文件定义 USB-C 5 V 输入、100 mA 来源预算、P1 为 3.3 V 50 mA、P2 为 5 V 30 mA。P1/P2 均是两针排针，1 脚为对应电源、2 脚接地。

```powershell
node src/cli.ts agent power-plan docs/development/power-example.json --budget-only
node src/cli.ts agent power-plan docs/development/power-example.json
node src/cli.ts agent power-plan docs/development/power-example.json --from ../previous-project
node src/cli.ts agent power-plan docs/development/power-example.json --from ../previous-project --build ../new-project
```

前三条只读。最后一条使用已登录的嘉立创 EDA 创建新工程，工程目录必须尚不存在。可省略 --from。结构化入口不需要模型或 API 密钥。若使用自然语言入口，双路示例为“设计一块 USB-C 5V 取电板，3.3V 稳压输出，负载 50mA，另加5V输出负载30mA，2P 排针输出，无需数据和 PD。”

## P8 需求与能力边界

- 版本 1 严格检查输入字段和单位。输入电压、来源电流上限、各路电压和负载均为正整数，单位 mV 和 mA。每个输出端口必须唯一。布尔选项 indicator 和 filterCap 分别控制输入电源指示灯与滤波电容。
- --budget-only 可独立核算多路理想输出功率和来源功率。功率单位 µW，示例分别是 315000 和 500000。此处未估算转换效率，不推断电源拓扑，也不代表器件选型通过。
- 生成阶段限 USB-C 5 V、无数据、无 PD。P1 可直出 5 V 或经 MCP1700 输出 3.3 V。P2 仅与 3.3 V 的 P1 组合。每路均须声明负载。按 LDO 近似输入电流等于负载电流计算，指示灯预留 4 mA，合计不得超过来源上限或项目上限 100 mA。此上限没有替代 USB 电流协商、浪涌、负载瞬态和热验证。P1 直出模式的负载保存在 contract 与 plan 中。
- 模块按依赖展开，稳压器必带输入 C1 和输出 C2，显式请求滤波时复用 C1。相同料号只核验一次封装，仍按位号逐只放置、逐脚验收。未知器件或不支持的输出组合在建工程前停止。

## P9 复用边界

--from 读取一个受信任的本地已验收工程目录。先核对 DONE 状态、任务和工程身份、需求、选型、运行步骤及制造文件摘要。仅继承显式指示灯和滤波选项，新需求显式 false 优先。来源摘要根据可选项和制造文件 SHA-256 计算，供本地追溯。请直接指定含 requirements.json 和 .wish 的目录。未完成的工程、已变动的制造文件或缺失证据不得用作模板。

新项目独立计算负载、选型、放置和校验；不继承工程 UUID、会话、凭据、布线或旧 DRC。来源摘要不能证明第三方工程真实性，也没有自动把旧工程的故障或几何参数提升为全局规则。

## 硬件设计规则

1. 原理图引脚沿其朝向直进直出，首段至少 20 个原理图坐标单位。若公共主干不能满足条件，改用同名网络局部短线；仍无安全路径时停止。检查范围是嘉立创工作流的出线规划。
2. U1 和 C1、C2 先组成局部布局，再参与全板聚类。局部焊盘包围盒预留 28 mil，读回位置后检查两只电容到 U1 原点不超过 5 mm。这些是本项目的筛选阈值。实际设计还需检查 VIN、VOUT 与对应电容焊盘间的走线长度和地回路。参考 [Microchip MCP1700 数据手册第 3 节](https://ww1.microchip.com/downloads/en/DeviceDoc/MCP1700-Data-Sheet-20001826F.pdf) 和 [TI SWRA640H 去耦布局示例](https://www.ti.com/lit/an/swra640h/swra640h.pdf)。
3. 稳压板在官方布线后按焊盘局部坐标检查走线是否正交穿过边界。对可处理的斜出线尝试轴向引出、中间 45° 转折、轴向进入。保留端点、网络、层和宽度，避开异网铜线、焊盘、过孔及已有分支。几何检查采用矩形包围盒近似，遇到未识别焊盘、检查数量少于声明引脚或仍有斜出时，稳压工作流停止导出。之后仍须复核飞线与官方 DRC。此规则属于项目布线偏好，特殊封装、差分对、射频和阻抗约束需另行设计。
4. 官方 DRC 不覆盖全部电气和机械要求。USB 接口开口到板边的装配关系、外壳避让、实际电源纹波与热性能均须另行复核。
