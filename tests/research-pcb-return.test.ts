import assert from 'node:assert/strict'
import test from 'node:test'
import {pieces,type Path} from '../src/agents/research/pcb-pour-geometry.ts'
import {signalProjections,witnessReturn} from '../src/agents/research/pcb-return.ts'
import {routeArea,type Trace} from '../src/agents/research/pcb-route-check.ts'
import {pourFixture,rect} from './research-pcb-pour-fixture.ts'

const span={layerId:2,netName:'CLOCK',x1:0,y1:0,x2:100,y2:0,width:8}
const solid=(...path:Path[])=>pieces({id:'f',fill:true,lineWidth:0,path},6)
const box=rect(-15,-30,115,30),slot=rect(38,5,50,-5)
const face=(...path:Path[])=>new Map([[2,solid(...path)]])

test('交错反焊盘之间允许全宽双向绕行，端点、层和预算不变',()=>{
  const sheet=face(box,rect(10,22,22,-1),rect(78,1,90,-22))
  const covers=(path:{x:number,y:number}[])=>sheet.get(2)!.some(s=>path.slice(1).every(({x,y},i)=>
    s.projects({...span,x1:path[i].x,y1:path[i].y,x2:x,y2:y})))
  const a={x:0,y:0},b={x:100,y:0}
  assert(covers([a,{x:8,y:-8},{x:92,y:8},b]))
  for(const [from,to] of [[a,b],[b,a]]){
    const proof=witnessReturn({...span,x1:from.x,x2:to.x},sheet,[],24)
    assert(proof,'缺少可行的交错绕行证明')
    const {path,offsetMil,extraMil}=proof
    assert.deepEqual(path[0],from);assert.deepEqual(path.at(-1),to)
    assert(path.some(p=>p.y<0)&&path.some(p=>p.y>0)&&covers(path))
    assert.equal(offsetMil,Math.max(...path.map(p=>Math.abs(p.y))))
    assert.equal(extraMil,path.slice(1).reduce((s,p,i)=>s+Math.hypot(p.x-path[i].x,p.y-path[i].y),0)-100)
    assert(extraMil>0&&extraMil<=24&&offsetMil<=24)
  }
  for(const max of [0,3])assert(!witnessReturn(span,sheet,[],max))
  assert(!witnessReturn({...span,layerId:1},sheet,[],24))
  assert(!witnessReturn(span,sheet,[{...a,hole:4}],24))
  const cut=new Map([[2,[...solid(rect(-15,-30,45,30)),...solid(rect(55,-30,115,30))]]])
  assert(!witnessReturn(span,cut,[],24))
  const narrow=face(box,rect(42,23,58,3.5),rect(42,-3.5,58,-23))
  assert(witnessReturn({...span,width:6},narrow,[],0))
  assert(!witnessReturn(span,narrow,[],24))
})

test('交错绕行旋转或镜像后仍受实际最大偏移限制',()=>{
  const fixtures=[
    [span,face(box,rect(10,1,22,-22),rect(78,22,90,-1))],
    [{...span,x2:0,y2:100},face(rect(-30,-15,30,115),rect(-22,22,1,10),rect(-1,90,22,78))],
  ] as const
  for(const [line,sheet] of fixtures){
    const proof=witnessReturn(line,sheet,[],7)
    assert(proof)
    const {path,extraMil,offsetMil}=proof
    assert.equal(offsetMil,7)
    assert.equal(extraMil,path.slice(1).reduce((s,p,i)=>s+Math.hypot(p.x-path[i].x,p.y-path[i].y),0)-100)
    assert(extraMil<offsetMil)
    assert(!witnessReturn(line,sheet,[],7-1e-8))
  }
})

test('回流宽于描边时，反焊盘切点的舍入仍需通过全宽覆盖，真实缺铜继续阻断',async()=>{
  const {board:b}=await pourFixture(),area=routeArea({placement:b.placed.placement,board:b.placed.request.board,rules:{...b.rules,signalMil:10}})
  const via={x:685,y:697.5,net:'S',hole:15,diameter:30}
  const lines:Trace[]=[{net:'S',layer:1,width:10,x1:632.7,y1:709.3,x2:670,y2:709.3},
    {net:'S',layer:1,width:10,x1:670,y1:709.3,x2:685,y2:697.5}]
  const testRadius=(r:number)=>{
    const {x,y}=via,plane=pieces({id:'solid',fill:true,lineWidth:8,path:[rect(590,610,780,790),
      [x-r,y,'ARC',-180,x+r,y,'ARC',-180,x-r,y]]},6)
    const layers=new Map([[2,plane]]),span=signalProjections(area,{placed:b.placed,lines,vias:[via]},'GND',6,layers)[0].projected!
    return {distance:Math.hypot(x-span.x2,y-span.y2),covered:plane[0].projects(span)}
  }
  const valid=testRadius(29.09999999999991)
  assert(valid.covered&&Math.abs(valid.distance-30.1)<1e-10)
  const outside=testRadius(29.151)
  assert(!outside.covered&&Math.abs(outside.distance-30)<1e-10)
})

test('仅按已绑定的过孔圆弧取实际交点，异网障碍、缺铜和错位轮廓不能扩大豁免',async()=>{
  const {board:b}=await pourFixture(),area=routeArea({placement:b.placed.placement,board:b.placed.request.board,rules:b.rules})
  const line:Trace={net:'S',layer:1,x1:50,y1:-110,x2:130,y2:-110,width:7}
  const board={placed:b.placed,lines:[line],vias:[{net:'S',x:50,y:-110,hole:12,diameter:24}]}
  const copper=(end:number,shift=0)=>{
    const x=50+shift,r=end-50+4
    return new Map([[2,pieces({id:'f',fill:true,lineWidth:8,path:[rect(10,-180,190,-20),
      [x-r,-110,'ARC',-180,x+r,-110,'ARC',-180,x-r,-110]]},6)]])
  }
  const start=(layers?:ReturnType<typeof copper>)=>signalProjections(area,board,'GND',6,layers)[0].projected!.x1
  assert(Math.abs(start()-71.5)<1e-7,'无测量保留原布线净距')
  assert(Math.abs(start(copper(72))-75.5)<1e-7)
  assert(Math.abs(start(copper(72.1))-75.6)<1e-7)
  assert(Math.abs(start(copper(72.14))-75.64)<1e-7)
  assert(Math.abs(start(copper(72.151))-75.5)<1e-7)
  assert(Math.abs(start(copper(72.1,-0.07))-75.5)<1e-7,'弧心错位')
  assert(Math.abs(start(face(rect(10,-180,190,-20),rect(27.9,-87.9,72.1,-132.1)))-75.5)<1e-7,'非过孔圆弧')
  assert(Math.abs(start(new Map([[1,copper(72.1).get(2)!]]))-75.5)<1e-7)
  board.lines.push({...line,layer:2,net:'VCC',x1:75,x2:75,y2:-90})
  assert(Math.abs(start(copper(72.1))-75.5)<1e-7)
})

test('方形通孔盘斜向出线按实际平行边交点扣除，只容许 SDK 半尺寸量化误差',async()=>{
  const {board:b}=await pourFixture(),parts=b.placed.placement.snapshot.parts
  const area=routeArea({placement:b.placed.placement,board:b.placed.request.board,rules:b.rules})
  const pin=parts.flatMap(p=>p.pads).find(p=>p.net==='VCC'&&p.layer===12)!
  pin.net='SIG';pin.w=pin.h=59.9
  Object.assign(area.sites.get('J1.1')!,{w:pin.w,h:pin.h,netName:pin.net})
  const lines:Trace[]=[{net:'SIG',layer:1,x1:225,y1:-325,x2:225,y2:-285,width:7},
    {net:'SIG',layer:1,x1:225,y1:-285,x2:245,y2:-265,width:7}]
  const start=(inset:number)=>{
    const ground=face(rect(150,-390,330,-200),rect(185,-325+39.95+inset,265,-365))
    return signalProjections(area,{placed:b.placed,lines,vias:[]},'GND',6,ground)[1].projected!.y1
  }
  assert(Math.abs(start(0.12)-(-325+43.45+0.12))<1e-7)
  assert(Math.abs(start(0.126)-(-325+43.45))<1e-7)
  pin.shape='ELLIPSE';delete pin.round
  const y=start(0.12),x=225+y+285
  assert(Math.abs(Math.hypot(x-pin.x,y-pin.y)-43.45)<1e-7,'圆盘不可借用方形直边')
})

test('信号过孔反焊盘与邻边相交时，只能借已绑定弧端的描边圆帽，半径上限不变',async()=>{
  const {board:b}=await pourFixture(),area=routeArea({placement:b.placed.placement,board:b.placed.request.board,rules:b.rules})
  const via={x:90,y:-120,net:'S',hole:12,diameter:24}
  const lines:Trace[]=[{net:'S',layer:1,width:7,x1:90,y1:-120,x2:80,y2:-110},
    {net:'S',layer:1,width:7,x1:80,y1:-110,x2:35,y2:-110}]
  const start=(d:number,shift=0)=>{
    const r=26.1,x=via.x+shift,u=x-Math.sqrt(r*r-d*d),angle=Math.asin(d/r)*180/Math.PI-90
    const path=[15,via.y+d,'L',u,via.y+d,'ARC',angle,x,via.y+r,'L',x,-40,15,-40,15,via.y+d]
    const plane=pieces({id:'f',fill:true,lineWidth:8,path:[path]},6)
    const p=signalProjections(area,{placed:b.placed,lines,vias:[via]},'GND',6,new Map([[2,plane]]))[1].projected!
    return {r:Math.hypot(p.x1-via.x,p.y1-via.y),covered:plane[0].projects(p)}
  }
  const edge=start(10.37)
  assert(edge.covered&&Math.abs(edge.r-25.64519983)<1e-7)
  assert(Math.abs(start(10.38).r-25.5)<1e-7,'超出 0.15 mil 不得扩大终端排除')
  assert(Math.abs(start(10.37,0.07).r-25.5)<1e-7,'圆心偏离')
  lines.push({net:'VCC',layer:2,width:10,x1:66,y1:-120,x2:66,y2:-100})
  assert(Math.abs(start(10.37).r-25.5)<1e-7,'异网铜不能借圆帽避让')
})

test('直投影不跨缝，局部绕行必须有同面足宽的连续地铜与精确起止点',()=>{
  const clear=face(box),hole=face(box,slot)
  assert.equal(witnessReturn(span,clear,[])?.extraMil,0)
  assert(!witnessReturn(span,hole,[]));assert(!witnessReturn(span,hole,[],3))
  const w=witnessReturn(span,hole,[],24);assert(w)
  assert.deepEqual(w.path[0],{x:0,y:0});assert.deepEqual(w.path.at(-1),{x:100,y:0})
  assert(w.offsetMil>=9&&w.offsetMil<=24&&w.extraMil>0&&w.extraMil<=24)
  for(const [i,p] of w.path.slice(1).entries()){
    const a=w.path[i]
    assert(hole.get(2)![0].projects({...span,x1:a.x,y1:a.y,x2:p.x,y2:p.y}))
  }
  assert(!witnessReturn(span,face(box,rect(-5,5,5,-5)),[],24),'不能移动端点绕过未证实的空区')
})

test('附近有铜、异层同形、分块、钻孔及小于全宽的狭颈不能替代真实连续覆盖',()=>{
  const narrow=face(box,rect(43,23,50,-23)),drill={x:47,y:0,hole:8}
  const split=new Map([[2,[...solid(rect(-15,-30,42,30)),...solid(rect(42.01,-30,115,30))]],[1,solid(box)]])
  assert(!witnessReturn(span,split,[],60));assert(!witnessReturn(span,narrow,[],60))
  assert(!witnessReturn(span,face(rect(-15,2,115,30)),[],60))
  assert(!witnessReturn(span,face(box),[drill]))
  assert(witnessReturn(span,face(box),[drill],24))
  assert(!witnessReturn(span,face(box),[drill,{...drill,y:16,hole:24},{...drill,y:-16,hole:24}],60))
})

test('回流可经实测同层地线和热焊辐条，不能借用异网、错层、钻孔或窄颈',async()=>{
  const {board:b}=await pourFixture(),left=solid(rect(-15,-20,20,20)),right=solid(rect(80,-20,115,20))
  b.placed.placement.snapshot.parts=[]
  const line:Trace={layer:2,net:'GND',width:10,x1:10,y1:0,x2:50,y2:0}
  const reference={net:'GND',board:{placed:b.placed,lines:[line],vias:[]}}
  const face=(w:number)=>new Map([[2,[...left,...right,...pieces({id:'spoke',lineWidth:w,fill:false,path:[[50,0,'L',90,0]]},6)]]])
  assert(!witnessReturn(span,face(10),[],30))
  assert.equal(witnessReturn(span,face(10),[],30,reference)?.extraMil,0)
  assert(!witnessReturn(span,face(7),[],30,reference))
  assert(!witnessReturn(span,face(10),[{x:60,y:0,hole:8}],30,reference))
  line.layer=1;assert(!witnessReturn(span,face(10),[],30,reference))
  line.layer=2;line.net='VCC';assert(!witnessReturn(span,face(10),[],30,reference))
})

test('双面地焊盘可经真实孔环局部回流，钻孔、未镀孔和绕行预算均不可忽略',async()=>{
  const {board:b}=await pourFixture(),part=b.placed.placement.snapshot.parts[0]
  const pad={...part.pads[0],x:50,y:0,hole:18,w:40,h:40,net:'GND',plated:true,shape:'ELLIPSE' as const,layer:12 as const}
  part.pads=[pad];b.placed.placement.snapshot.parts=[part]
  const reference={net:'GND',board:{placed:b.placed,lines:[],vias:[]}}
  const plane=new Map([[2,[...solid(rect(-15,-25,39,25)),...solid(rect(61,-25,115,25))]]])
  const path=witnessReturn(span,plane,[pad],40,reference)
  assert(path&&path.extraMil>0&&path.extraMil<=40&&path.offsetMil>=13)
  assert(!witnessReturn(span,plane,[pad],5,reference))
  pad.hole=26;assert(!witnessReturn(span,plane,[pad],40,reference))
  pad.hole=18;pad.plated=false;assert(!witnessReturn(span,plane,[pad],40,reference))
})

test('回流借补地孔铜环须有匹配的地网、钻孔与足宽铜环，异网不能冒充参考地',async()=>{
  const {board:b}=await pourFixture()
  b.placed.placement.snapshot.parts=[]
  const via={x:50,y:0,hole:18,diameter:40,net:'GND'}
  const reference={net:'GND',board:{placed:b.placed,lines:[],vias:[via]}}
  const plane=new Map([[2,[...solid(rect(-15,-25,39,25)),...solid(rect(61,-25,115,25))]]])
  assert(witnessReturn(span,plane,[via],40,reference))
  assert(!witnessReturn(span,plane,[],40,reference))
  assert(!witnessReturn(span,plane,[{...via,hole:12}],40,reference))
  via.diameter=32;assert(!witnessReturn(span,plane,[via],40,reference))
  via.diameter=40;via.net='VCC';assert(!witnessReturn(span,plane,[via],40,{...reference,net:'VCC'}))
})
