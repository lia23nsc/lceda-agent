import test from 'node:test';
import assert from 'node:assert/strict';
import { choose, classify, queries, type Candidate } from '../src/design/recipes/typec-selection.ts';

const usb: Candidate = {
  code: 'C11', name: 'socket', footprint: 'TYPE-C-SMD_TYPE-C-6P',
  query: queries[0]!, description: '公母:母;触点数量:6P;', voltage:'5V',
  pins: ['B9=VBUS','A9=VBUS','A12=GND','B12=GND','B5=CC2','A5=CC1','7=EH'],
};
const resistor: Candidate = {
  code:'C12', name:'5.1K', footprint:'R0603', query:queries[1]!,
  description:'厚膜电阻;阻值:5.1kΩ;精度:±1%;', voltage:'', pins:['2=2','1=1'],
};
const output = { ...resistor, code:'C13', name:'header', query:queries[2]!,
  description:'插针结构:1x2P;间距:2.54mm;', footprint:'HDR-TH_2P-P2.54-V-M' };

test('selection is independent of result order and has no fixed code fallback', () => {
  const rows = [usb, output, resistor, {...usb, code:'C99', footprint:usb.footprint+'-1'}];
  assert.deepEqual(choose(rows), { usb:'C11', cc1:'C12', cc2:'C12', output:'C13' });
  assert.deepEqual(choose(rows), choose([...rows].reverse()));
  assert.throws(() => choose([usb,resistor]), /output/);
  assert.ok(queries.every(q => !/C[0-9]{4,}/.test(q)));
});

test('unverified USB signal, insufficient voltage and unknown extra pins are rejected', () => {
  for (const bad of [{voltage:'3V'}, {voltage:''}, {pins:usb.pins.slice(1)},
    {pins:[...usb.pins,'8=NC']}, {description:'公母:母;触点数量:16P;'}]) {
    assert.notEqual(classify({...usb,...bad}), 'usb');
  }
});

test('require explicit resistance, footprint, tolerance and two pin output', () => {
  for (const bad of [{footprint:'R0805'}, {description:'阻值:15.1kΩ;精度:±1%;'},
    {description:'阻值:5.1kΩ;精度:±5%;'}, {description:''}]) {
    assert.notEqual(classify({...resistor,...bad}), 'resistor');
  }
  assert.notEqual(classify({...output,pins:['1=1','3=3']}), 'output');
  assert.notEqual(classify({...output,description:'插孔结构:1x2P;间距:2.54mm;'}), 'output');
});
