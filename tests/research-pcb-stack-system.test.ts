import assert from 'node:assert/strict'
import test from 'node:test'
import {routeRequest} from '../src/agents/research/pcb-stack-route-evidence.ts'
import {planStackRoutes} from '../src/agents/research/pcb-stack-route-plan.ts'
import {stackSystemFixture} from './research-pcb-stack-route-fixture.ts'
import {pieces} from '../src/agents/research/pcb-pour-geometry.ts'
import {systemFill} from './research-pcb-stack-fill-fixture.ts'

test('电源层板边孔与内部孔连成开口，孔间无铜且两侧保留铜',()=>{
  const board={minX:0,minY:-800,maxX:1000,maxY:0}
  const vias=[{x:836,y:-766,diameter:24,net:'BUS_B'},{x:812,y:-736,diameter:24,net:'GND'}]
  const raw=systemFill(board,'VCC',[],vias,[],false)
  const path=raw.map(r=>r.map((v,i)=>typeof v==='number'&&r[i-1]!=='ARC'?v*10:v))
  const [plane]=pieces({id:'power',path,fill:true,lineWidth:8},6)
  assert.equal(path.length,1)
  for(const [x,y] of [[836,-766],[812,-736],[824,-751],[836,-784]])assert(!plane.covers({x,y},0))
  for(const [x,y] of [[780,-736],[870,-766],[812,-706]])assert(plane.covers({x,y},0))
})

test('同一禁铜区下沿连接板边孔，上沿与内部过孔重叠，回读为单一开口',()=>{
  const board={minX:0,minY:-800,maxX:1000,maxY:0}
  const vias=[[896,-776],[916,-664]].map(([x,y])=>({x,y,diameter:24,net:'OTHER'}))
  const raw=systemFill(board,'REF',[],vias,[[905.72,-756.90,'L',968.71,-756.90,968.71,-693.90,905.72,-693.90,905.72,-756.90]],false)
  const path=raw.map(r=>r.map((v,i)=>typeof v==='number'&&r[i-1]!=='ARC'?v*10:v))
  const [plane]=pieces({id:'ref',path,fill:true,lineWidth:8},6)
  assert.equal(path.length,1)
  for(const [x,y] of [[896,-776],[916,-664],[916,-683],[934,-710]])assert(!plane.covers({x,y},0))
  for(const [x,y] of [[887,-664],[945,-664],[916,-634],[860,-776]])assert(plane.covers({x,y},0))
})

test('板边反焊盘与禁铜区相交时开口贯通，保留矩形和圆弧外的铜',()=>{
  const board={minX:0,minY:-800,maxX:1000,maxY:0}
  const via={x:896,y:-776,diameter:24,net:'OTHER'}
  const raw=systemFill(board,'REF',[],[via],[[905.72,-756.90,'L',968.71,-756.90,968.71,-693.90,905.72,-693.90,905.72,-756.90]],false)
  const path=raw.map(r=>r.map((v,i)=>typeof v==='number'&&r[i-1]!=='ARC'?v*10:v))
  const [plane]=pieces({id:'ref',path,fill:true,lineWidth:8},6)
  assert.equal(path.length,1)
  for(const [x,y] of [[896,-776],[901,-760],[933,-730]])assert(!plane.covers({x,y},0))
  for(const [x,y] of [[860,-776],[896,-740],[940,-778]])assert(plane.covers({x,y},0))
})

test('下板边的反焊盘裁入轮廓，开口两侧保留铜和规定净距',()=>{
  const board={minX:0,minY:-800,maxX:1000,maxY:0}
  const via={x:896,y:-776,diameter:24,net:'OTHER'}
  const raw=systemFill(board,'REF',[],[via],[],false)
  const path=raw.map(r=>r.map((v,i)=>typeof v==='number'&&r[i-1]!=='ARC'?v*10:v))
  assert.equal(path.length,1)
  const arc=path[0].indexOf('ARC')
  assert(arc>=2)
  for(const j of [arc-2,arc+2]){
    assert.equal(path[0][j+1],-784)
    const gap=Math.hypot(Number(path[0][j])-via.x,-784-via.y)-4-via.diameter/2
    assert(gap>=10&&gap<=10.15)
  }
  const [plane]=pieces({id:'ref',path,fill:true,lineWidth:8},6)
  assert(!plane.covers({x:via.x,y:-787},0))
  for(const dx of [-32,32])assert(plane.covers({x:via.x+dx,y:-787},0))
})

test('八层四页的第二页器件 UID 被替换时，布线前停止且零写入',async()=>{
  const f=await stackSystemFixture()
  assert.equal(f.target.plan.pages.length,4)
  const ref=f.target.plan.pages[1].parts[0].ref
  f.schematic.find(c=>c.designator===ref)!.uniqueId='changed'
  const r=await f.run()
  assert(!r.ok)
  assert.equal(r.issues[0].path,'/pcb/identities')
  assert.deepEqual(f.writes(),[])
})

test('八层缺少预算、端口对调、内层错网、过期身份或额外信号均在首次读取前停止',async()=>{
  for(const fault of ['budget','ports','plane','identity','extra']){
    const f=await stackSystemFixture(),e=f.options.signalEvidence!
    if(fault==='budget')Reflect.deleteProperty(e.context.power,'budget')
    if(fault==='ports')e.context.request.ports.power.reverse()
    if(fault==='plane')e.stack.copper.find(p=>p.layerId===19)!.net='GND'
    if(fault==='identity')e.target.projectId='f'.repeat(32)
    if(fault==='extra')e.report.groups.push(structuredClone(e.report.groups[0]))
    const r=await f.run()
    assert(!r.ok,fault)
    assert.match(r.issues[0].path,/^\/(pcb\/stack\/signals|signalGroups)(\/|$)/,fault)
    assert.deepEqual(f.events,[],fault)
    assert.deepEqual(f.writes(),[],fault)
  }
})

test('八层模拟回读按实际板边开口，在两个重叠过孔之间不留铜',async()=>{
  const f=await stackSystemFixture()
  await f.run()
  const paths=f.poured[0].pourFills[0].path.getSourceStrictComplex()
  assert(paths[0].includes('ARC'),'板边相交的避让孔应裁进外轮廓')
  assert(paths.slice(1).some(r=>r.includes('ARC')),'内部异网过孔应保留圆弧')
  const path=paths.map(r=>r.map((v,i)=>typeof v==='number'&&r[i-1]!=='ARC'?v*10:v))
  const [plane]=pieces({id:'ground',path,fill:true,lineWidth:8},6)
  const vias=f.vias.filter(v=>v.net!=='GND')
  const right=f.request.board.maxX-12,axis=right-4
  const edge=vias.find(v=>axis-v.x<v.diameter/2+10+4)!
  assert(edge,'避让孔应与 8 mil 描边的中心线相交')
  const i=path[0].indexOf('ARC')
  for(const j of [i-2,i+2]){
    assert.equal(path[0][j],axis)
    const clearance=Math.hypot(axis-edge.x,Number(path[0][j+1])-edge.y)-4-edge.diameter/2
    assert(clearance>=10-1e-7&&clearance<=10.15+1e-7)
  }
  assert(!plane.covers({x:right-1,y:edge.y},0))
  for(const dy of [-30,30])assert(plane.covers({x:right-1,y:edge.y+dy},0))
  const pair=vias.flatMap((a,i)=>vias.slice(i+1).filter(b=>Math.hypot(a.x-b.x,a.y-b.y)<44).map(b=>[a,b]))
  assert(pair.length>0)
  for(const [a,b] of pair)assert(!plane.covers({x:(a.x+b.x)/2,y:(a.y+b.y)/2},0))
})

test('八层回读旧板框铜形时停止，不得保存',async()=>{
  const f=await stackSystemFixture()
  f.state.fault='stale-fill-size'
  const r=await f.run()
  assert(!r.ok)
  assert.equal(r.issues[0].path,'/stack/pour/write')
  assert(f.events.includes('stack-poured'))
  assert(!f.writes().includes('save'))
})

for(const layer of [15,16,17,18,19,20])
test('八层异网孔缺少避让，在内层 '+layer+' 拦截保存',async()=>{
  const f=await stackSystemFixture()
  f.state.fault='missing-cut-'+layer
  const r=await f.run()
  assert(!r.ok)
  assert.equal(r.issues[0].path,'/stack/return/plane/'+layer)
  assert(!f.writes().includes('save'))
})

for(const gap of [15,36])test('八层四地两电源逐面创建禁布区、保存并独立重开，间距 '+gap+' mil',async()=>{
  const f=await stackSystemFixture(gap),r=await f.run()
  assert(r.ok,JSON.stringify(r.ok?null:r.issues))
  assert.deepEqual(r.value.raw.observation.regions.map(q=>q.layer).sort(),[15,16,17,18,19,20])
  assert.deepEqual(r.value.report.planes.map(p=>p.layer),[15,17,18,20])
  assert.deepEqual(r.value.report.powerPlanes?.map(p=>p.layer),[16,19])
  assert.equal(f.writes().filter(w=>w==='save').length,1)
  const writes=f.writes(),after=await f.reopen(r.value)
  assert(after.ok,JSON.stringify(after.ok?null:after.issues))
  assert.deepEqual(after.value.report,r.value.report)
  assert.deepEqual(f.writes(),writes)
})

test('八层传感器禁布区写入不明立即停止',async()=>{
  const f=await stackSystemFixture()
  f.state.fault='unknown-region'
  const result=await f.run()
  assert(!result.ok)
  assert.equal(result.issues[0].path,'/stack/pour/write')
  assert.deepEqual(f.writes().filter(e=>!['line','via'].includes(e)),['region'])
})

test('12 mil 地线无法通过约 11.81 mil 的传感器出口，不得自动缩窄',async()=>{
  const f=await stackSystemFixture()
  const {plan,input}=routeRequest(f.target,f.placed,f.options)
  const result=planStackRoutes({...plan,rules:{...plan.rules,groundMil:12}},input)
  assert(!result.ok)
  assert.equal(result.issues[0].code,'ROUTE_BLOCKED')
  assert.equal(result.issues[0].path,'/routes/GND/U6.4/C6.1')
  assert.deepEqual(f.writes(),[])
})

for(const gap of [15,36])test('八层四页六组逐脚核对与相邻焊盘直出，器件间距 '+gap+' mil',async()=>{
  const f=await stackSystemFixture(gap)
  const {plan,input}=routeRequest(f.target,f.placed,f.options)
  assert.equal(input.board.gapMil,gap)
  assert.equal(plan.rules.clearanceMil,6)
  assert.equal(f.target.plan.pages.length,4)
  assert.equal(f.options.signalEvidence!.report.groups.length,6)
  assert.deepEqual(plan.copper.map(c=>c.layerId),[1,15,16,17,18,19,20,2])
  const pins=f.target.input.design.compiled.wiring.nets.flatMap(n=>n.pins.map(p=>[p,n.name]))
  const pads=input.placement.snapshot.parts.flatMap(p=>p.pads.map(a=>[p.ref+'.'+a.number,a.net]))
  assert.deepEqual(pads.sort(),pins.sort())
  const routed=planStackRoutes(plan,input)
  assert(routed.ok,JSON.stringify(routed.ok?null:routed.issues))
  assert(routed.value.route.lines.length>0)
  assert.deepEqual(f.writes(),[])
})
