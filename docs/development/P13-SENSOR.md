# P13 受限中文需求到真实原理图

本轮验证已知的 SHT40-AD1B-R3。该器件在 P13 首批用过，不能计作第二种陌生器件盲测。单电源 CAN 只做了两种合成引脚排列的离线编译。下一步仍需验证陌生器件的资料发现、条件判定与自主选型。

## 证据边界

- 由操作者给出精确型号、标准模式、端口和总线条件。需求使用下列受限中文句式，各分句可换序。未覆盖的要求会阻断。提取阶段不调用模型。
- 导入 [Sensirion SHT4x 7.3](https://sensirion.com/media/documents/33FD6951/6A7C10A0/HT_DS_Datasheet_SHT4x_V7.3.pdf)。按字节摘要和版本锁定，提取第 9、11、15、17、22 页的供电、模式、封装、脚表、独立焊盘和订货地址。第 3 页图 1 的 100 nF 经人工核对。电容额定值参照 [Yageo CC0603KRX7R9BB104](https://datasheet.octopart.com/CC0603KRX7R9BB104-Yageo-datasheet-181968726.pdf)。物理焊盘和焊膏仍需 PCB 复核。
- qwen-plus 在有限候选中自行提案。首次 1 次 complete、1 次 HTTP，299 输入、271 输出 Token，6478 ms。未改动模型连接。首次独立工程成功，5 件、4 网、14 个连接脚、1 个未连接 EP。两线分别为 4.7 kΩ。在 100 pF 假设下标称上升时间约 398 ns。ERC 零错误零警告，无单脚网。保存重开逐脚一致，两次窗口关闭。未做 PCB、实物或断电恢复验收。
- 真实回执在库外，独立复核器不调用生产编译器。对六个副本分别修改 ERC、关闭身份、页标识、重开网表、器件脚名和模型计量，重新生成摘要后全部拦截。摘要只能核对文件一致性。当前实机复核限定本次无中断流程，恢复工程另行检查，不能以模拟或恢复结果替代首次通过。

## 复现

先在仓库外新目录准备已核对的原厂 PDF 和 UTF-8 的 goal.txt。使用已具备 pypdf 7.4.2 的 uv 离线环境。各输出目录必须不存在。

```text
设计 SHT40-AD1B-R3 温湿度模块，3.3 V 单电源，I2C 100 kHz，主机无上拉，四针顺序为供电、地、时钟、数据，总电容 100 pF，上升时间 1000 ns，灌电流 3 mA，低电平 0.4 V，去耦 100 nF
```

```powershell
node scripts/research-design.ts --extract "$run/goal.txt" --out "$run/input"
node scripts/research-part.ts --sht-document "$run/source.pdf" --out "$run/research"
```

下条命令会调用模型，默认使用 qwen-plus。保留末尾输出的方案摘要，检查 plan.json。

```powershell
node scripts/research-design.ts --plan "$run/research" --input "$run/input" --model --out "$run/plan"
```

仅获准后把本版摘要赋给 $approved 并单独运行建板命令。最后的只读复核可以独立运行。真实路径使用现有 P11 执行器及额外的官方库和逐件核验。不要把旧版模拟输出当作真实结果。

```powershell
node scripts/research-design.ts --build "$run/plan" --approved $approved --out "$run/build"
node scripts/research-verify.ts --run "$run/build"
```
