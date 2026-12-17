import type { PinNet } from '../src/lceda/schematic-netlist.ts';

export type Placement = { designator: string; componentId: string; deviceName: string; lcsc: string; pins: Array<{ number: string; name: string }> };
export function checkFilter(nets: PinNet[], placements: Placement[], indicator:boolean) {
  const cap = placements.find(p=>p.designator==='C1');
  const endpoints = nets.flatMap(n=>n.pins).filter(p=>p.startsWith('C1.'));
  if (placements.length!==(indicator?7:5) || nets.length!==(indicator?5:4) ||
      cap?.pins.length!==2 || endpoints.length!==2 ||
      !nets.find(n=>n.name==='VBUS_5V')?.pins.includes('C1.1') ||
      !nets.find(n=>n.name==='GND')?.pins.includes('C1.2'))
    throw Error('Incorrect filter connection');
}

export function checkIndicator(nets: PinNet[], placements: Placement[], filterCap=false) {
  const count = filterCap ? 18 : 16;
  const led = placements.find(p=>p.designator==='D1');
  const limit = placements.find(p=>p.designator==='R3');
  const positive = led?.pins.find(p=>p.name==='+');
  const negative = led?.pins.find(p=>p.name==='-');
  if (placements.length!==(filterCap?7:6) || nets.length!==5 || !limit || !positive || !negative ||
      positive.number===negative.number) throw Error('Missing indicator evidence');
  const branch = nets.find(n=>n.name==='LED_A');
  const supply = nets.find(n=>n.name==='VBUS_5V');
  const ground = nets.find(n=>n.name==='GND');
  const endpoints = nets.flatMap(n=>n.pins);
  if (branch?.pins.length!==2 || !branch.pins.includes('D1.'+positive.number) ||
      !branch.pins.includes('R3.2') || !ground?.pins.includes('D1.'+negative.number) ||
      !supply?.pins.includes('R3.1') || new Set(endpoints).size!==count || endpoints.length!==count)
    throw Error('Incorrect LED polarity or series connection');
}

export function typecGraph(nets: PinNet[], placements: Placement[], selectedOutput?: string): string {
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
  const output = placements.find(part => part !== connector && (selectedOutput ? part.lcsc === selectedOutput : /HEADER|CONNECTOR|CONN|XH.*2P|B-2100S02P/i.test(part.deviceName)) &&
    part.pins.length === 2 &&
    part.pins.some(pin => groundNet.pins.includes(part.designator + '.' + pin.number)) &&
    part.pins.some(pin => supplyNet.pins.includes(part.designator + '.' + pin.number)),
  );
  if (!output) throw new Error('缺少实际引出 VBUS 与 GND 的 2P 输出接口');
  const outputSupply = output.pins.find(pin => supplyNet.pins.includes(output.designator + '.' + pin.number));
  const outputGround = output.pins.find(pin => groundNet.pins.includes(output.designator + '.' + pin.number));
  if (outputSupply?.number !== '1' || outputGround?.number !== '2') {
    throw new Error('参考输出接口必须固定为 1 脚 VBUS、2 脚 GND');
  }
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
      throw new Error('CC 引脚需要各自通过一只经料号确认的 5.1kΩ 电阻到 GND。通用 0603 图元不足以说明阻值。');
    }
    const ccPin = resistor.pins.find(pin => net.pins.includes(resistor.designator + '.' + pin.number));
    const groundPin = resistor.pins.find(pin => groundNet.pins.includes(resistor.designator + '.' + pin.number));
    if (ccPin?.number !== '1' || groundPin?.number !== '2') {
      throw new Error(`参考电阻 ${resistor.designator} 必须固定为 1 脚接 CC、2 脚接 GND`);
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
