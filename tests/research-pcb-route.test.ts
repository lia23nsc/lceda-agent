import assert from 'node:assert/strict'
import test from 'node:test'
import {planRoutes,verifyRoutes,type RouteInput,type RoutePlan,type Trace} from '../src/agents/research/pcb-route.ts'
import {freeTrace,freeVia,routeArea,routeCoordinate,splitBranches} from '../src/agents/research/pcb-route-check.ts'
import {planStitches} from '../src/agents/research/pcb-stitch.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'
import {lineLineDistance,padLineDistance} from '../src/kernel/checker/geometry.ts'

function fixture():RouteInput{
  const part=(ref:string,x:number,y:number,nets:string[]):PcbPart=>({ref,id:ref,x,y,rotation:0,layer:1,footprintUuid:'f'+ref,
    bbox:{minX:x-14,minY:y-14,maxX:x+14,maxY:y+14+50*(nets.length-1)},
    pads:nets.map((net,i)=>({number:String(i+1),id:ref+'p'+i,net,x,y:y+i*50,w:20,h:20,rotation:0,layer:1,
      shape:'RECT',hole:null,plated:false}))})
  const parts=[part('IC8',256.17,150.2,['SUP','RET','SIG']),part('C7',345.08,164.6,['SUP','RET']),
    part('P1',60,65,['SUP','RET','SIG']),part('U9',160,160,[''])]
  for(const p of parts[2].pads)Object.assign(p,{layer:12,hole:10,plated:true})
  return {placement:{snapshot:{parts,projectId:'proj',schematicUuid:'sch',pcbUuid:'pcb',unit:'mil',
    layers:{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null}},moves:[],ports:[],keepouts:['U9.1'],thermal:[],checks:[],
    capacitors:[{supply:'SUP',ground:'RET',powerPins:['IC8.1','C7.1'],returnPins:['IC8.2','C7.2'],maxMm:4}]},
    board:{minX:0,minY:0,maxX:450,maxY:340,marginMil:20,gapMil:8,maxBypassMm:4,minThermalMm:10},
    rules:{signalMil:7,powerMil:10,groundMil:12,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:12,viaDiameterMil:24}}
}

test('启用铺铜时信号投影避开对面焊盘，省略策略保留双层原路径',()=>{
  const i=fixture(),{parts}=i.placement.snapshot,p=parts[3],a=p.pads[0]
  i.placement.keepouts=[]
  Object.assign(p,{layer:2,y:250.2,bbox:{minX:146,maxX:174,minY:236.2,maxY:264.2}})
  Object.assign(a,{layer:2,y:p.y})
  const pad=routeArea(i).sites.get('U9.1')!
  const hasConflict=(p:RoutePlan)=>p.lines.some(l=>l.net==='SIG'&&l.layer===1&&
    padLineDistance(pad,{...l,layerId:2,netName:'SIG'})<i.rules.clearanceMil)
  const old=planRoutes(i);assert(old.ok&&hasConflict(old.value))
  const r=planRoutes(i,{minNeckMil:5,maxReturnMil:80})
  assert(r.ok&&!hasConflict(r.value));assert(verifyRoutes(i,r.value).ok)
  assert.equal(r.value.exits.unknown+r.value.exits.diagonal.length,0)
  assert.deepEqual(planRoutes(i),old)
})

test('热焊模式避让接地通孔的隔热槽，保留常规路径、直出、去耦及补孔条件',()=>{
  const i=fixture(),p=i.placement.snapshot.parts[3],policy={minNeckMil:6,maxReturnMil:80,maxDetourMil:80}
  i.placement.keepouts=[]
  Object.assign(p,{y:230,bbox:{minX:146,maxX:174,minY:216,maxY:244}})
  Object.assign(p.pads[0],{y:p.y,net:'RET',layer:12,hole:8,plated:true})
  const blocked=planRoutes(i,policy);assert(blocked.ok&&!planStitches(i,blocked.value,policy).ok)
  assert.deepEqual(planRoutes(i,policy,'thermal'),blocked)
  i.placement.snapshot.parts[2].pads[1].hole=8
  const before=structuredClone(i),pad=routeArea(i).sites.get('U9.1')!
  const risk=(r:RoutePlan)=>r.lines.some(l=>l.net==='SIG'&&padLineDistance(pad,{...l,netName:l.net,layerId:3-l.layer})<10)
  const base=planRoutes(i,policy);assert(base.ok&&risk(base.value))
  const next=planRoutes(i,policy,'thermal');assert(next.ok&&!risk(next.value))
  assert(verifyRoutes(i,next.value).ok&&planStitches(i,next.value,policy).ok)
  assert.deepEqual(next.value.loops,base.value.loops);assert.deepEqual(next.value.vias,base.value.vias)
  assert.deepEqual(planRoutes(i,policy),base);assert.deepEqual(i,before)
  i.repair={nets:['SUP'],prior:base.value}
  const frozen=planRoutes(i,policy,'thermal');assert(frozen.ok)
  assert.deepEqual(frozen.value.lines.filter(l=>l.net!=='SUP'),base.value.lines.filter(l=>l.net!=='SUP'))
})

test('定向重布信号需保护已布对面电源线的铺铜余量，保留原线和孔',()=>{
  const i=fixture(),old=planRoutes(i);assert(old.ok)
  const lines=old.value.lines.filter(l=>l.net==='RET'||l.net==='SUP'&&l.x1>250&&l.x2>250&&l.y1>=150&&l.y2>=150)
  const path=[[60,65],[110,65],[110,250],[185,250],[185,105],[256.17,105],[256.17,150.2]]
  for(const [k,[x2,y2]] of path.slice(1).entries()){
    const [x1,y1]=path[k]
    lines.push({net:'SUP',width:10,layer:k===5?1:2,x1,y1,x2,y2})
  }
  const prior={lines,vias:[{x:256.17,y:105,net:'SUP',diameter:24,hole:12}]}
  i.repair={nets:['SIG'],prior}
  const expected=structuredClone(prior),r=planRoutes(i,{minNeckMil:6,maxReturnMil:80});assert(r.ok)
  assert.deepEqual(r.value.lines.filter(t=>t.net!=='SIG'),expected.lines)
  assert.deepEqual(r.value.vias.filter(t=>t.net!=='SIG'),expected.vias)
  const geom=(l:Trace)=>({...l,netName:l.net,layerId:l.layer})
  for(const l of r.value.lines.filter(t=>t.net==='SIG'))for(const t of lines)if(t.net==='SUP'&&l.layer!==t.layer)
    assert(lineLineDistance(geom(l),geom(t))>=10)
  assert(verifyRoutes(i,r.value).ok)
})

test('整面投影被隔断时仍能给出合法铜线候选，双面物理阻挡仍然拒绝',()=>{
  const i=fixture(),p=i.placement.snapshot.parts[3],policy={minNeckMil:6,maxReturnMil:80}
  i.placement.keepouts=[]
  Object.assign(p,{layer:2,y:170,bbox:{minX:141,minY:20,maxX:179,maxY:320}})
  Object.assign(p.pads[0],{layer:2,y:170,w:36,h:298})
  const r=planRoutes(i,policy);assert(r.ok&&verifyRoutes(i,r.value).ok)
  i.placement.keepouts=['U9.1'];assert(!planRoutes(i,policy).ok)
})

test('非法工艺、层证据、无网禁铜和去耦归属在寻路前阻断',()=>{
  for(const edit of [(i:RouteInput)=>i.rules.signalMil=NaN,(i:RouteInput)=>i.rules.viaHoleMil=25,
    (i:RouteInput)=>i.rules.clearanceMil=0,(i:RouteInput)=>i.rules.stepMil=0.000001,
    (i:RouteInput)=>i.placement.snapshot.layers.copperOrder=null,(i:RouteInput)=>i.placement.snapshot.layers.layerCount=4,
    (i:RouteInput)=>i.placement.keepouts[0]='IC8.2',(i:RouteInput)=>i.placement.capacitors[0].returnPins[0]='IC8.3',
    (i:RouteInput)=>i.placement.capacitors[0].maxMm=0.5]){
    const i=fixture();edit(i);const result=planRoutes(i);assert(!result.ok&&!('value' in result),String(edit))
  }
})

test('不同器件的空脚不是同一电气网络，焊盘间距不足须写铜前阻断',()=>{
  const i=fixture(),{parts}=i.placement.snapshot,p=structuredClone(parts[3])
  p.id=p.ref='U10';p.x+=22;p.bbox.minX+=22;p.bbox.maxX+=22
  p.pads[0].id='other';p.pads[0].x=p.x
  parts.push(p)
  const r=planRoutes(i)
  assert(!r.ok&&r.issues[0].code==='ROUTE_INVALID')
})

test('走线按网类选宽，非网格脚正交直出，去耦两路独立计算真实同面铜长',()=>{
  const i=fixture(),original=structuredClone(i),r=planRoutes(i)
  assert(r.ok,JSON.stringify(r.ok?null:r.issues));assert.deepEqual(i,original);assert.deepEqual(planRoutes(i),r)
  const {lines,loops,exits}=r.value
  assert(lines.every(l=>l.width===({SUP:10,RET:12,SIG:7} as Record<string,number>)[l.net]))
  assert.equal(loops.length,1);assert(loops[0].powerMm<=4&&loops[0].returnMm<=4)
  assert(loops[0].powerMm>Math.hypot(345.08-256.17,14.4)*0.0254)
  assert.equal(exits.unknown+exits.diagonal.length,0);assert(exits.checked>=8)
  assert(verifyRoutes(i,{lines:[...lines].reverse(),vias:r.value.vias}).ok)
})

test('底面贴片与顶面异网焊盘投影重叠时，分别正交引出，错层或漏孔不能连通',()=>{
  const i=fixture(),{parts}=i.placement.snapshot,{x,y}=parts[0].pads[0],p=structuredClone(parts[1])
  Object.assign(p,{id:'R3',ref:'R3',footprintUuid:'fR3',x,y:y+25,layer:2,rotation:270,
    bbox:{minX:x-14,maxX:x+14,minY:y-14,maxY:y+64}})
  p.pads.forEach((a,k)=>Object.assign(a,{id:p.ref+'p'+k,x,y:y+50*k,net:k?'SUP':'SIG',rotation:270,layer:2}))
  parts.push(p)
  const r=planRoutes(i);assert(r.ok,JSON.stringify(r.ok?null:r.issues))
  const {lines,vias,exits}=r.value
  assert(verifyRoutes(i,r.value).ok);assert.equal(exits.unknown+exits.diagonal.length,0)
  for(const a of p.pads){
    const t=lines.find(l=>l.net===a.net&&l.layer===2&&(l.x1===a.x&&l.y1===a.y||l.x2===a.x&&l.y2===a.y))
    assert(t&&(t.x1===t.x2||t.y1===t.y2))
    assert(!verifyRoutes(i,{lines:lines.map(l=>l===t?{...l,layer:1}:l),vias}).ok)
    const via=vias.find(v=>v.net===a.net);assert(via)
    assert(!verifyRoutes(i,{lines,vias:vias.filter(v=>v!==via)}).ok)
  }
  p.pads[0].layer=1;assert(!verifyRoutes(i,r.value).ok)
})

test('并联去耦共享引出线，不在主控焊盘叠写同网铜线，铜长按主控脚算至每只电容',()=>{
  const i=fixture(),{parts}=i.placement.snapshot,second=structuredClone(parts[1])
  second.id=second.ref='C8';second.x=390;second.bbox.minX=376;second.bbox.maxX=404
  for(const p of second.pads){p.id='extra'+p.number;p.x=390}
  parts.push(second)
  i.placement.capacitors.push({...i.placement.capacitors[0],powerPins:['IC8.1','C8.1'],returnPins:['IC8.2','C8.2']})
  const r=planRoutes(i);assert(r.ok,JSON.stringify(r.ok?null:r.issues))
  for(const p of second.pads){
    assert(r.value.lines.some(t=>t.net===p.net&&t.x1===345.08&&t.y1===p.y&&t.x2===390&&t.y2===p.y))
  }
  const [a,b]=r.value.loops
  assert(Math.abs(b.powerMm-a.powerMm-(390-345.08)*0.0254)<1e-6)
  assert(Math.abs(b.returnMm-a.returnMm-(390-345.08)*0.0254)<1e-6)
  i.board.maxBypassMm=3.2
  assert(!verifyRoutes(i,r.value).ok,'主控到第二只并联电容的路径超限')
})

test('同面同网的内部十字交叉按各自方向拆为四段，不连接异面、异网或延长线交点',()=>{
  const a:Trace={x1:120,y1:60,x2:190,y2:130,net:'SIG',layer:2,width:7},b={...a,x1:665,y1:110,x2:145,y2:110}
  const expected=[{...a,x2:170,y2:110},{...a,x1:170,y1:110},{...b,x2:170},{...b,x1:170}]
  assert.deepEqual(splitBranches([a,b]),expected)
  assert.deepEqual(splitBranches(expected),expected)
  for(const other of [{...b,net:'RET'},{...b,layer:1 as const},{...b,x2:171}])
    assert.deepEqual(splitBranches([a,other]),[a,other])
})

test('同一交点多线斜交、端点重合和反向重叠只保留唯一非零线段',()=>{
  const a:Trace={x1:10.2,y1:10.2,x2:30.4,y2:30.4,net:'RET',layer:1,width:12}
  const b={...a,y1:30.4,y2:10.2},c={...a,x1:20.3,x2:20.3}
  const split=splitBranches([a,b,c,{...a,x1:30.4,y1:30.4,x2:20.3,y2:20.3}])
  assert.equal(split.length,6)
  for(const t of split)assert.notEqual(t.x1===20.3&&t.y1===20.3,t.x2===20.3&&t.y2===20.3)
  assert.deepEqual(splitBranches(split),split)
})

test('负向末位浮差在原点统一为正零，超过阈值的原始坐标不变',()=>{
  assert.equal(routeCoordinate(-2e-13),0)
  assert.equal(routeCoordinate(-2e-12),-2e-12)
  assert.equal(routeCoordinate(689.6000000000001),689.6)
})

test('实测末位浮差可复核，实际位移、缩窄、反向重复及零长度仍阻断',()=>{
  const i=fixture(),r=planRoutes(i);assert(r.ok)
  const p=structuredClone(r.value),t=p.lines[0]
  t.x1+=1.2e-13
  const v=verifyRoutes(i,p);assert(v.ok);assert.deepEqual(v.value,r.value)
  assert.notEqual(t.x1,r.value.lines[0].x1)
  t.x1+=1e-9;assert(!verifyRoutes(i,p).ok)
  const a=r.value.lines[0]
  for(const extra of [{...a,x2:a.x1,y2:a.y1},{...a,x1:a.x2,x2:a.x1,y1:a.y2,y2:a.y1}])
    assert(!verifyRoutes(i,{lines:[...r.value.lines,extra],vias:r.value.vias}).ok)
  t.x1=a.x1;t.width-=1e-13;assert(!verifyRoutes(i,p).ok)
})

test('有公共起点的重复短段或悬空支线不得算作合格连通',()=>{
  const i=fixture(),r=planRoutes(i);assert(r.ok)
  const a=i.placement.snapshot.parts[1].pads[0]
  for(const x of [a.x-7,a.x+30]){
    const extra:Trace={x1:a.x,y1:a.y,x2:x,y2:a.y,width:10,layer:1,net:a.net}
    assert(!verifyRoutes(i,{lines:[...r.value.lines,extra],vias:r.value.vias}).ok)
  }
})

test('两焊盘偏移小于半个焊盘时也不允许在焊盘内转弯偏心引出',()=>{
  const i=fixture(),[u,c]=i.placement.snapshot.parts
  for(const p of c.pads)p.y-=10
  c.y-=10;c.bbox.minY-=10;c.bbox.maxY-=10
  const a=u.pads[0],b=c.pads[0],r=planRoutes(i);assert(r.ok)
  const sup=r.value.lines.filter(l=>l.net==='SUP')
  assert(sup.some(l=>l.y1===a.y&&l.y2===a.y&&(l.x1===a.x||l.x2===a.x)))
  assert(sup.some(l=>l.y1===b.y&&l.y2===b.y&&(l.x1===b.x||l.x2===b.x)))
})

test('实测断线、缩窄、跨层虚连、过孔压盘、斜出、同名孤岛与异网交叉均不得通过',()=>{
  const i=fixture(),r=planRoutes(i);assert(r.ok)
  for(const edit of [(p:RoutePlan)=>p.lines.splice(0,1),(p:RoutePlan)=>p.lines[0].width--,
    (p:RoutePlan)=>p.lines[0].layer=2,(p:RoutePlan)=>p.vias.push({x:60,y:65,net:'SUP',hole:12,diameter:24}),
    (p:RoutePlan)=>p.lines[0].x1+=1,(p:RoutePlan)=>p.lines[0].net='OTHER',
    (p:RoutePlan)=>p.lines.push({x1:393,y1:30,x2:411,y2:30,width:7,net:'SIG',layer:1}),
    (p:RoutePlan)=>p.lines.push({...p.lines[0],net:'SIG',width:7})]){
    const p=structuredClone(r.value);edit(p);assert(!verifyRoutes(i,p).ok,String(edit))
  }
})

test('无网 EP 双面禁铜，普通顶面 NC 允许从底面跨越，必要时用成对通孔绕障',()=>{
  const i=fixture(),{parts}=i.placement.snapshot
  const u=parts[3]
  u.bbox={minX:141,minY:20,maxX:179,maxY:320}
  Object.assign(u.pads[0],{y:170,w:36,h:298})
  assert(!planRoutes(i).ok,'禁铜隔断双层')
  i.placement.keepouts=[]
  for(const p of parts[2].pads)Object.assign(p,{layer:1,hole:null,plated:false})
  const r=planRoutes(i);assert(r.ok,JSON.stringify(r.ok?null:r.issues));assert(r.value.vias.length>=6)
  assert(r.value.lines.some(l=>l.layer===2));assert(verifyRoutes(i,r.value).ok)
  const changed=structuredClone(r.value);changed.vias.pop();assert(!verifyRoutes(i,changed).ok)
  i.placement.keepouts=['U9.1'];assert(!verifyRoutes(i,r.value).ok)
})

function sensorInput(){
  const i=fixture(),{parts}=i.placement.snapshot,p=parts[3],a=p.pads[0]
  p.bbox={minX:116,minY:124,maxX:204,maxY:196}
  p.pads=['SIG','AUX','SUP','RET'].map((net,j)=>({...a,id:'s'+j,net,number:String(j+1),
    x:160+(j<2?-27.56:27.56),y:160+(j===0||j===3?15.75:-15.75),w:19.685,h:11.811}))
  parts.push({...p,ref:'J3',id:'J3',x:60,y:260,bbox:{minX:46,minY:246,maxX:74,maxY:274},
    pads:[{...a,id:'other',x:60,y:260,net:'AUX'}]})
  i.placement.keepouts=[]
  i.placement.thermal=[{sensor:p.ref,source:'IC8',distanceMm:2}]
  i.rules.groundMil=10
  return i
}

test('传感器本体下两面禁铜，计入线宽和过孔直径，仅允许同网沿功能焊盘外侧引出',()=>{
  const area=routeArea(sensorInput()),empty={lines:[],vias:[]}
  const wire:Trace={x1:187.56,y1:144.25,x2:217,y2:144.25,layer:1,net:'SUP',width:10}
  assert(freeTrace(area,empty,wire))
  assert(!freeTrace(area,empty,{...wire,width:12}))
  assert(!freeTrace(area,empty,{...wire,x2:160}))
  assert(!freeTrace(area,empty,{...wire,layer:2}))
  assert(!freeTrace(area,empty,{...wire,layer:2,y1:195,y2:195}))
  assert(freeTrace(area,empty,{...wire,layer:2,y1:197,y2:197}))
  assert(!freeVia(area,empty,{x:160,y:160,net:'SUP',hole:12,diameter:24}))
  assert(!freeVia(area,empty,{x:160,y:202,net:'SUP',hole:12,diameter:24}))
})

test('四角功能焊盘允许正交出线和绕行，本体禁铜复核涵盖多余的第五枚未用焊盘',()=>{
  const i=sensorInput(),r=planRoutes(i)
  assert(r.ok,JSON.stringify(r.ok?null:r.issues))
  assert(verifyRoutes(i,r.value).ok)
  i.rules.groundMil=12;assert(!planRoutes(i).ok)
  i.rules.groundMil=10
  const p=i.placement.snapshot.parts[3]
  p.pads.push({...p.pads[0],id:'center',number:'5',net:'',x:160,y:160})
  assert(!verifyRoutes(i,r.value).ok)
})

test('焊盘取整误差范围内，线宽也不能在本体下越出圆角焊盘',()=>{
  const i=sensorInput(),p=i.placement.snapshot.parts[3]
  for(const a of p.pads){a.w-=0.03;a.round=100}
  const area=routeArea(i),empty={lines:[],vias:[]}
  const wire:Trace={x1:187.56,y1:144.25,x2:217,y2:144.25,layer:1,net:'SUP',width:11.811}
  assert(!freeTrace(area,empty,wire))
  assert(freeTrace(area,empty,{...wire,width:10}))
})

test('定向重布只替换指定网络，不能借重布沿用断裂或错宽的保留网络',()=>{
  const i=fixture(),r=planRoutes(i);assert(r.ok)
  const prior=structuredClone(r.value),keep=(l:Trace)=>l.net!=='SIG'
  prior.lines=prior.lines.filter(keep)
  i.repair={prior,nets:['SIG']}
  const re=planRoutes(i);assert(re.ok);assert.deepEqual(re.value.rerouted,['SIG'])
  assert.deepEqual(re.value.lines.filter(keep),prior.lines)
  i.repair.nets=['unknown'];assert(!planRoutes(i).ok)
  i.repair.nets=['SIG'];prior.lines[0].width--;assert(!planRoutes(i).ok)
})
