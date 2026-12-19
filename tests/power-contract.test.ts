import test from 'node:test';
import assert from 'node:assert/strict';
import {replayInput} from '../src/agents/typec-input.ts';
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkLoads,compilePower} from '../src/agents/power-contract.ts';
import {regulatorLayout,closeCaps} from '../src/kernel/layout/regulator.ts';
import {inspectExits,straighten} from '../src/kernel/layout/pad-exits.ts';

const request={version:1,inputMv:5000,sourceMa:100,connector:'usb-c',data:false,pd:false,
  outputs:[{port:'P1',mv:3300,ma:50},{port:'P2',mv:5000,ma:30}]};
test('独立负载、来源预算、未支持电路和未知字段均须明确',()=>{
  const plan=compilePower(request);
  assert.equal(plan.status,'ready');
  assert.equal(plan.totalMa,80);
  for(const patch of [{sourceMa:79},{lockedParts:{}},{outputs:[{port:'P1',mv:3300}]},
    {outputs:[...request.outputs,request.outputs[0]]},{inputMv:12000},{pd:true}])
    assert.throws(()=>compilePower({...request,...patch}));
});
test('跨工程复用模块时重新计算负载，禁止覆盖新需求',()=>{
  const prior={indicator:true,filterCap:true};
  const plan=compilePower(request,prior);
  assert.equal(plan.totalMa,84);
  assert.ok(plan.active.includes('indicator'));
  assert.equal(compilePower({...request,indicator:false},prior).totalMa,80);
  assert.throws(()=>compilePower({...request,sourceMa:80},prior));
});
test('局部器件组压缩电容间距，拒绝过远和缺件',()=>{
  const nodes=['U1','C1','C2','J1'].map(id=>({id,w:id==='U1'?130:80,h:65}));
  const out=regulatorLayout(nodes,new Map(),240);
  const rows=nodes.map(n=>({des:n.id,...out.pos.get(n.id)!}));
  assert.ok(closeCaps(rows));
  assert.equal(closeCaps(rows.slice(1)),false);
  assert.equal(closeCaps(rows.map(p=>p.des==='C1'?{...p,x:p.x+500}:p)),false);
});
test('焊盘局部坐标检测直出、斜入、异层与缺少几何',()=>{
  const pad={net:'N',x:0,y:0,w:20,h:30,angle:0,layer:1};
  const line={net:'N',layer:1,x1:0,y1:0,x2:40,y2:0};
  assert.equal(inspectExits([pad],[line]).checked,1);
  assert.equal(inspectExits([pad],[{...line,y2:40}]).diagonal.length,1);
  assert.equal(inspectExits([{...pad,angle:45}],[{...line,y2:40}]).diagonal.length,0);
  assert.equal(inspectExits([pad],[{...line,layer:2}]).unknown,1);
});

test('模板复用后重新验证用电计划，不接受过期或伪造预算',t=>{
  const dir=mkdtempSync(join(tmpdir(),'power-plan-'));
  const file=join(dir,'requirements.json');
  t.after(()=>{unlinkSync(file);rmdirSync(dir)});
  const evidence=compilePower(request,{indicator:true,filterCap:false}).evidence;
  const saved={...evidence,workflow:'power/v1',taskId:'new'};
  writeFileSync(file,JSON.stringify(saved));
  assert.deepEqual(replayInput(dir,'new'),evidence.spec);
  writeFileSync(file,JSON.stringify({...saved,contract:{...request,sourceMa:80}}));
  assert.throws(()=>replayInput(dir,'new'),/POWER_BUDGET/);
  writeFileSync(file,JSON.stringify({...saved,plan:{...saved.plan,totalMa:5}}));
  assert.throws(()=>replayInput(dir,'new'),/Invalid structured/);
});

test('只替换斜出焊盘的铜线，保留端点、网络、层和宽度，避开异网',()=>{
  const pad={net:'V',x:0,y:0,w:20,h:20,angle:0,layer:1};
  const l={id:'a',net:'V',x1:0,y1:0,x2:80,y2:80,layer:1,width:6};
  const obstacle={...l,id:'b',net:'X',x1:25,y1:0,x2:80,y2:0};
  const edits=straighten({pads:[pad],lines:[l,obstacle],vias:[]});
  assert.equal(edits.length,1);
  const lines=edits[0]!.segments;
  assert.equal(lines[0]!.x2,0);
  assert.equal(lines.at(-1)!.y2,80);
  assert.equal(inspectExits([pad],lines).diagonal.length,0);
  assert.ok(lines.every(s=>s.layer===1 && s.net==='V' && s.width===6));
  assert.equal(straighten({pads:[pad],lines:[{...l,layer:11}],vias:[]}).length,0);
});

test('短斜线仍检查直角候选，保留端点和线宽',()=>{
  const pad={net:'V',x:0,y:0,w:20,h:20,angle:0,layer:1};
  const l={id:'a',net:'V',x1:0,y1:0,x2:24,y2:5,layer:1,width:6};
  const segments=straighten({pads:[pad],lines:[l],vias:[]})[0]!.segments;
  assert.equal(inspectExits([pad],segments).diagonal.length,0);
  assert.ok(segments.every(s=>s.width===6));
  assert.equal(segments.at(-1)?.y2,5);
});

test('跨电路功率预检与可执行配方分离',()=>{
  const other={...request,inputMv:12000,connector:'barrel'};
  assert.equal(checkLoads(other).demandUw,315000);
  assert.throws(()=>compilePower(other),/UNSUPPORTED/);
  assert.throws(()=>checkLoads({...other,sourceMa:10}),/POWER_BUDGET/);
  assert.throws(()=>compilePower(request,{indicator:1,filterCap:false} as never),/Invalid/);
});

test('异网障碍封死两侧时不得强改，分支落在线段内部也不改',()=>{
  const pad={net:'V',x:0,y:0,w:20,h:20,angle:0,layer:1};
  const l={id:'a',net:'V',x1:0,y1:0,x2:80,y2:80,layer:1,width:6};
  const vias=[{net:'X',x:20,y:0,diameter:20},{net:'Y',x:0,y:20,diameter:20}];
  assert.equal(straighten({pads:[pad],lines:[l],vias}).length,0);
  const branch={...l,id:'b',x1:40,y1:40,x2:40};
  assert.equal(straighten({pads:[pad],lines:[l,branch],vias:[]}).length,0);
});
