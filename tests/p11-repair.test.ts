import test from 'node:test';
import assert from 'node:assert/strict';
import {missingWires,verifiedBranches} from '../src/agents/open-repair.ts';
import {checkF103} from '../src/agents/f103.ts';

test('只修复身份一致且官方空网表和零线同时成立的工程',()=>{
  const n=[{name:'A',pins:['J1.1','J2.1']}];
  const p=['J1','J2'].map(designator=>({designator,componentId:designator}));
  const a=p.map(v=>({designator:v.designator,id:v.componentId}));
  assert.equal(missingWires(n,n,[],p,a,0).documentWire,true);
  for(const observed of [null,n])assert.throws(()=>missingWires(n,n,observed,p,a,0));
  assert.throws(()=>missingWires(n,n,[],p,a,1));
  assert.throws(()=>missingWires(n,n,[],p,a.slice(1),0));
  assert.throws(()=>missingWires(n,[],[],p,a,0));
});

test('F103 LQFP48 缺失供电脚、调试脚并网和错封装均阻断',()=>{
  const pins=Array.from({length:48},(_,i)=>({number:String(i+1),name:'P'}));
  const labels:Record<string,string>={1:'VBAT',7:'NRST',8:'VSSA',9:'VDDA',23:'VSS_1',24:'VDD_1',34:'PA13',35:'VSS_2',36:'VDD_2',37:'PA14',44:'BOOT0',47:'VSS_3',48:'VDD_3'};
  for(const p of pins)p.name=labels[p.number]??'P';
  const nets=['1 9 24 36 48','8 23 35 47','34','37','44','7'].map((s,i)=>({name:'N'+i,pins:s.split(' ').map(x=>'U1.'+x)}));
  checkF103('U1',pins,nets);
  assert.throws(()=>checkF103('U1',pins.map(p=>p.number==='7'?{...p,name:'PA7'}:p),nets));
  assert.throws(()=>checkF103('U1',pins.slice(1),nets));
  assert.throws(()=>checkF103('U1',pins,nets.slice(1)));
  assert.throws(()=>checkF103('U1',pins,[...nets.slice(0,2),{name:'X',pins:['U1.34','U1.37']},...nets.slice(4)]));
});

test('部分中断只保留经实际支线和官方网表双重确认的引脚',()=>{
  const all=[{name:'GND',pins:['J1.2','J2.2']}];
  const live=[{name:'GND',pins:['J1.2']}];
  const wire={net:'GND',points:[{x:1,y:2},{x:21,y:2}]};
  const pins=new Map([['J1.2',{geom:{x:1,y:2}}]]);
  assert.deepEqual([...verifiedBranches(all,live,[wire],pins)],['J1.2']);
  assert.throws(()=>verifiedBranches(all,live,[wire,wire],pins));
  assert.throws(()=>verifiedBranches(all,live,[wire],new Map()));
  assert.throws(()=>verifiedBranches(all,live,[{...wire,net:'VCC'}],pins));
  assert.throws(()=>verifiedBranches(all,[{name:'VCC',pins:['J1.2']}],[wire],pins));
});