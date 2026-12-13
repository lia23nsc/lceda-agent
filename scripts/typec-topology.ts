import type { PinNet } from '../src/lceda/schematic-netlist.ts';

export type Placement = { designator: string; componentId: string; deviceName: string; lcsc: string; pins: Array<{ number: string; name: string }> };
export function typecGraph(nets: PinNet[], placements: Placement[]): string {
  const connectors = placements.filter(part =>
    ['CC1', 'CC2'].every(role => part.pins.some(pin => pin.name.toUpperCase() === role)),
  );
  if (connectors.length !== 1) throw new Error('测试用例要求恰好一个具备 CC1 与 CC2 的 USB Type-C 接口');
  const connector = connectors[0]!;
  const connectorNets = (role: string) => connector.pins.filter(pin => pin.name.toUpperCase() === role)
    .map(pin => nets.find(net => net.pins.includes(connector.designator + '.' + pin.number)));
  const ground = connectorNets('GND');
  const vbus = connectorNets('VBUS');
  const groundNet = ground[0];
  const supplyNet = vbus[0];
  if (!groundNet || !supplyNet || groundNet === supplyNet ||
      ground.some(net => net !== groundNet) || vbus.some(net => net !== supplyNet)) {
    throw new Error('USB Type-C 的 GND 或 VBUS 引脚归属不一致');
  }
  const output = placements.find(part => part !== connector && /HEADER|CONNECTOR|CONN|XH.*2P|B-2100S02P/i.test(part.deviceName) &&
    part.pins.length === 2 &&
    part.pins.some(pin => groundNet.pins.includes(part.designator + '.' + pin.number)) &&
    part.pins.some(pin => supplyNet.pins.includes(part.designator + '.' + pin.number)),
  );
  if (!output) throw new Error('缺少实际引出 VBUS 与 GND 的 2P 输出接口');
  const used = new Set<Placement>();
  const roles = new Map([[connector.designator, 'usb:' + connector.lcsc], [output.designator, 'output:' + output.lcsc]]);
  const cc1 = connectorNets('CC1')[0];
  const cc2 = connectorNets('CC2')[0];
  if (!cc1 || !cc2 || cc1 === cc2) throw new Error('CC1 与 CC2 必须各有独立网络');
  for (const [role, net] of [['CC1', cc1], ['CC2', cc2]] as const) {
    const resistor = placements.find(part => /^R\d+$/i.test(part.designator) && part.pins.length === 2 &&
      part.pins.some(pin => net.pins.includes(part.designator + '.' + pin.number)) &&
      part.pins.some(pin => groundNet.pins.includes(part.designator + '.' + pin.number)),
    );
    if (!resistor || used.has(resistor) || net.pins.length !== 2 ||
        !/5[.,]1\s*k|5k1|5100\s*(?:ω|ohm)/i.test(resistor.deviceName)) {
      throw new Error('CC 引脚需要各自通过一只经料号确认的 5.1kΩ 电阻到 GND，可查 C269716。通用 0603 图元不足以说明阻值。');
    }
    used.add(resistor);
    roles.set(resistor.designator, 'pulldown:' + role + ':' + resistor.lcsc);
  }
  return JSON.stringify(nets.map(net => net.pins.map(ref => {
    const dot = ref.indexOf('.');
    const role = roles.get(ref.slice(0, dot));
    return role ? role + ref.slice(dot) : ref;
  }).sort().join(',')).sort());
}
