import test from 'node:test';
import assert from 'node:assert/strict';
import {auditBoard,compactCopper} from '../src/kernel/layout/board-rules.ts';

const parts=[{ref:'X2',device:'socket',footprint:'fp',side:'T',rotation:90,edgeMm:{top:2,left:6,right:6,bottom:8}}];
const socket={ref:'X2',device:'socket',footprint:'fp',side:'T',rotation:90,edge:'top',faceMm:3,minOverhangMm:0,maxOverhangMm:1,openingMm:10};
const rules={connectors:[socket],rails:[{net:'V',minMil:8},{net:'0V',minMil:10}],
  capacitors:[{supply:'V',ground:'0V',powerPins:['IC.1','C5.1'],returnPins:['IC.2','C5.2'],maxMm:2}]};
const copper={lines:[{net:'V',width:8},{net:'0V',width:10}],
  pads:['IC.1','C5.1','IC.2','C5.2'].map((pin,i)=>({pin,net:i<2?'V':'0V',x:i*50,y:0,layer:1}))};
test('回执保留每网最窄线，非法宽度及跨层不能通过',()=>{
  const saved=compactCopper({lines:[...copper.lines,{net:'V',width:6},{net:'0V',width:NaN}],
    pads:copper.pads.map(p=>p.pin==='C5.1'?{...p,layer:2}:p)});
  assert.equal(saved.lines.length,2);
  assert.deepEqual(auditBoard(parts,saved,rules).map(r=>r.status),['pass','fail','unknown','unknown','pass']);
});
test('非 Type-C 器件、任意网络名和两组焊盘距离',()=>{
  assert.deepEqual(auditBoard(parts,copper,rules).map(r=>r.status),['pass','pass','pass','pass','pass']);
});
test('插口朝向、突出量、边角余量和电源地线局部缩颈',()=>{
  for(const change of [{rotation:0},{faceMm:1},{openingMm:13}])
    assert.equal(auditBoard(parts,copper,{...rules,connectors:[{...socket,...change}]})[0]?.status,'fail');
  const result=auditBoard(parts,{...copper,lines:[...copper.lines,{net:'V',width:6},{net:'0V',width:9}],
    pads:copper.pads.map(p=>p.pin==='C5.2'?{...p,x:250}:p)},rules);
  assert.deepEqual(result.map(r=>r.status),['pass','fail','fail','pass','fail']);
});
test('缺铜线、封装型号不符、重复引脚、错误网络及无效阈值',()=>{
  assert.ok(auditBoard([],undefined,rules).every(r=>r.status==='unknown'));
  assert.equal(auditBoard([{...parts[0]!,device:'other'}],copper,rules)[0]?.status,'unknown');
  assert.equal(auditBoard(parts,{...copper,pads:[...copper.pads,...copper.pads]},rules)[3]?.status,'unknown');
  assert.equal(auditBoard(parts,{...copper,pads:copper.pads.map(p=>({...p,net:'bad'}))},rules)[4]?.status,'fail');
  assert.throws(()=>auditBoard(parts,copper,{...rules,rails:[{net:'V',minMil:-1}]}));
});
