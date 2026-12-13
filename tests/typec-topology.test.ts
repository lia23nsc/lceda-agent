import test from 'node:test';
import assert from 'node:assert/strict';
import { typecGraph, type Placement } from '../scripts/typec-topology.ts';

function example(usb: string, output: string) {
  const part = (designator: string, lcsc: string, deviceName: string, pins: string[]): Placement => ({
    designator, componentId: designator + '-fixture', lcsc, deviceName,
    pins: pins.map((name, n) => ({ name, number: String(n + 1) })),
  });
  const placements = [
    part(usb, 'C456012', 'TYPE-C 6P', ['VBUS', 'GND', 'CC1', 'CC2']),
    part(output, 'C124375', 'B-2100S02P-A110', ['1', '2']),
    part('R1', 'C269716', '5.1K', ['1', '2']), part('R2', 'C269716', '5.1K', ['1', '2']),
  ];
  const nets = [
    {name: 'VBUS', pins: [usb + '.1', output + '.1']},
    {name: 'GND', pins: [usb + '.2', output + '.2', 'R1.2', 'R2.2']},
    {name: 'CC1', pins: [usb + '.3', 'R1.1']},
    {name: 'CC2', pins: [usb + '.4', 'R2.1']},
  ];
  return { placements, nets };
}
test('位号变化保持同一电气拓扑，交换了输出脚时产生不同指纹', () => {
  const one = example('T1', 'B1');
  const two = example('J1', 'P1');
  const first = typecGraph(one.nets, one.placements);
  assert.equal(first, typecGraph(two.nets, two.placements));
  two.nets[0]!.pins[1] = 'P1.2';
  two.nets[1]!.pins[1] = 'P1.1';
  assert.throws(() => typecGraph(two.nets, two.placements), /1 脚 VBUS/);
});
