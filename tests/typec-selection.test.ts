import test from 'node:test';
import assert from 'node:assert/strict';
import { choose, classify, queries, replayCandidates, type Candidate } from '../src/design/recipes/typec-selection.ts';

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

test('重放保留参与排序的候选并去掉无关记录和额外字段',()=>{
  const rows=[usb,output,resistor,{...resistor,code:'C98',raw:'private'}, {...usb,code:'C99',pins:[]}];
  const saved=replayCandidates(rows);
  assert.equal(saved.length,4);
  assert.ok(!JSON.stringify(saved).includes('private'));
  assert.deepEqual(choose(saved),choose(rows));
});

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

test('独立电容选型不依赖结果顺序，缺件与角色冲突时停止',()=>{
  const cap={...resistor,query:queries[5]!,code:'C14',footprint:'C0603',name:'1uF',voltage:'16V',
    description:'容值:1uF;精度:±10%;额定电压:16V;温度系数:X7R;'};
  const base=[usb,resistor,output];
  const rows=[...base,cap,{...cap,code:'C15'}];
  assert.deepEqual(choose(rows,false,true),{usb:'C11',cc1:'C12',cc2:'C12',output:'C13',filterCap:'C14'});
  assert.deepEqual(choose(rows,false,true),choose([...rows].reverse(),false,true));
  assert.deepEqual(choose(rows),choose(base));
  assert.throws(()=>choose(base,false,true),/filterCap/);
  assert.throws(()=>choose([...base,{...cap,code:usb.code}],false,true),/Conflicting/);
});
