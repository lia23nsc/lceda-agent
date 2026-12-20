import test from 'node:test';
import assert from 'node:assert/strict';
import {pullupRange,checkBus} from '../src/agents/bus.ts';
import {sensorUnused} from '../src/agents/sht40.ts';

const limits={volts:3.3,capPf:100,riseNs:1000,sinkMa:3,lowV:0.4};
test('只有已核对的 EP 能被识别为独立焊盘，未知第五脚和错序均拒绝',()=>{
  const device=(names:string[])=>({ref:'U4',pins:names.map((name,i)=>({name,number:String(i+1)}))});
  const names=['SDA','SCL','VDD','VSS'];
  assert.deepEqual(sensorUnused(device(names)),[]);
  assert.deepEqual(sensorUnused(device([...names,'EP'])),['U4.5']);
  assert.throws(()=>sensorUnused(device([...names,'VSS'])));
  assert.throws(()=>sensorUnused(device(['SCL','SDA','VDD','VSS','EP'])));
});
test('上拉上下界随负载和上升时间变化，不能满足时停止',()=>{
 const r=pullupRange(limits);
 assert.equal(Math.round(r.min),967);
 assert.equal(Math.round(r.max),11802);
 assert.throws(()=>pullupRange({...limits,riseNs:20}));
 assert.throws(()=>pullupRange({...limits,capPf:NaN}));
});
test('通用规则拒绝错误电压和空板',()=>{
 const k={model:'fixture',labels:{1:'SCL',2:'VSS',3:'VDD',4:'SDA'},minV:2,maxV:3.6,bypassNF:100};
 assert.throws(()=>checkBus([],{...limits,volts:5},k),/电压/);
 assert.throws(()=>checkBus([],limits,k),/器件/);
});

test('另一引脚排列可通过，漏接、反接、过强或过弱上拉均在写入前拒绝',()=>{
  const k={model:'fictional',labels:{1:'GND',2:'SDA',3:'SCL',4:'VDD'},minV:2,maxV:3.6,bypassNF:100};
  const part=(ref:string,spec:string,...nets:string[])=>({ref,spec,pins:Object.fromEntries(nets.map((n,i)=>[i+1,n]))});
  const parts=[part('U2',k.model,'GND','SDA','SCL','VCC'),part('J2','HDR4','VCC','GND','SCL','SDA'),
    part('C3','100nF','GND','VCC'),part('R5','4.7k','SCL','VCC'),part('R6','4.7k','VCC','SDA')];
  assert.equal(checkBus(parts,limits,k).wiring.nets.length,4);
  for(let i=0;i<parts.length;i++)assert.throws(()=>checkBus(parts.filter((_,j)=>j!==i),limits,k));
  assert.throws(()=>checkBus([...parts,part('R7','2k','VCC','SDA'),part('R8','2k','VCC','SDA')],limits,k),/SDA/);
  assert.throws(()=>checkBus(parts,{...limits,capPf:300},k),/上拉/);
  assert.throws(()=>checkBus(parts.map(p=>p.ref==='J2'?part('J2','HDR4','VCC','GND','SDA','SCL'):p),limits,k),/接口/);
  assert.throws(()=>checkBus(parts.map(p=>p.ref==='C3'?part('C3','100nF','SCL','SDA'):p),limits,k),/旁路/);
  assert.throws(()=>checkBus(parts.map(p=>p.ref==='U2'?part('U2',k.model,'VCC','SDA','SCL','GND'):p),limits,k),/手册/);
});
