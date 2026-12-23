import assert from 'node:assert/strict'
import test from 'node:test'
import {planStack,verifyStack,type StackInput,type StackPlan} from '../src/agents/research/pcb-stack.ts'
import {stackRouting,verifyStackRouting,type StackGeometry} from '../src/agents/research/pcb-stack-routing.ts'
import type {PcbPad} from '../src/agents/research/pcb-transfer.ts'

// Simulate independent layer rows, including the SDK's bottom layer ID 2.
function fixture(n=4,rules:Partial<StackInput['rules']>={}){
  const refs=n===4?[2,0,0,3]:n===6?[2,0,2,5,0,5]:[2,0,2,0,0,7,0,7]
  const input:StackInput={profile:n===4?'JLC04161H-7628':n===6?'JLC06161H-3313':'JLC08161H-7628',ground:'0V',
    roles:refs.map((reference,i)=>reference?{kind:'signal',reference}:i===3&&n===8?{kind:'power',net:'SUP'}:{kind:'ground'}),
    rules:{signalMil:7,powerMil:10,groundMil:10,clearanceMil:6,edgeMil:12,viaHoleMil:10,viaDiameterMil:20,
      stepMil:5,via:'through',finish:'ENIG',...rules}}
  const factory=planStack(input);assert(factory.ok)
  const {copper,dielectrics}=factory.value,ids=copper.map(l=>l.layerId)
  const layers=ids.map(id=>({id,type:'SIGNAL',layerStatus:1})).reverse()
  const rows=copper.flatMap(({layerId,mm},i)=>{
    const row={kind:'copper',layerId,zIndex:2*i,layerType:i===0?'TOP':i===n-1?'BOTTOM':'SIGNAL',thickness:mm}
    const d=dielectrics[i]
    return d?[row,{kind:'dielectric',layerId:361+i,zIndex:2*i+1,layerType:'SUBSTRATE',material:d.material,permittivity:d.dk,thickness:d.mm}]:[row]
  })
  const checked=verifyStack(input,{count:n,layers,stackup:{unit:'mm',layers:rows,totalThickness:factory.value.laminateMm}})
  assert(checked.ok)
  const via=(net:string,x:number,y:number)=>({net,x,y,hole:input.rules.viaHoleMil,diameter:input.rules.viaDiameterMil,copperSpan:[...ids]})
  const geometry:StackGeometry={maxReturnMil:50,pads:[],differentialPairs:[],vias:[via('CLK',150,100),via('0V',150,150)],
    lines:[{net:'CLK',layer:1,x1:50,y1:100,x2:150,y2:100,width:7},{net:'CLK',layer:2,x1:150,y1:100,x2:250,y2:100,width:7}]}
  return {plan:checked.value,factory:factory.value,geometry,via}
}
const pth=(net:string,x:number,y:number):PcbPad=>({id:`${x}/${y}`,number:'1',net,x,y,w:24,h:24,hole:12,shape:'ELLIPSE',rotation:0,layer:12,plated:true})

test('板厂预览和只验铜序不足以启动，拒绝篡改层号、位置、参考地和制造下限',()=>{
  const {factory,plan}=fixture(6)
  assert(!stackRouting(factory).ok)
  for(const alter of [(p:StackPlan)=>p.verification='copper',(p:StackPlan)=>p.copper[0].referenceId=18,
    (p:StackPlan)=>p.copper[1].net='GND',(p:StackPlan)=>p.copper[1].layerId=2,(p:StackPlan)=>p.copper[2].position=4,
    (p:StackPlan)=>p.copper.reverse(),(p:StackPlan)=>p.limits.viaToCopperMm=0,(p:StackPlan)=>p.dielectrics.pop()]){
    const copy=structuredClone(plan);alter(copy);assert(!stackRouting(copy).ok,String(alter))
  }
})

test('走线不能借用地面、电源面、工艺层或未开通层，普通入口拒绝差分对及缺失的登记读数',()=>{
  const {plan,geometry}=fixture(8)
  for(const layer of [0,3,12,15,17,20,21,361]){
    const g=structuredClone(geometry);g.lines[0].layer=layer
    assert(!verifyStackRouting(plan,g).ok,String(layer))
  }
  for(const differentialPairs of [[{name:'pair',positiveNet:'CLK',negativeNet:'other'}],undefined]){
    const r=verifyStackRouting(plan,{...geometry,differentialPairs} as StackGeometry)
    assert(!r.ok&&r.issues[0].code.startsWith('DIFFERENTIAL_'))
  }
  geometry.lines[0].net='CAN_H'
  const r=verifyStackRouting(plan,geometry);assert(!r.ok&&r.issues[0].code==='DIFFERENTIAL_REQUIRED')
})

test('两端碰巧同坐标、盲孔、缺漏中间层或过孔只接单一信号层都不能算作贯通',()=>{
  const {plan,geometry}=fixture(6)
  for(const span of [[1,2],[1,15,16],[1,15,17,16,18,2],[1,15,16,17,18,2,2],null]){
    const g=structuredClone(geometry);Object.assign(g.vias[0],{copperSpan:span});assert(!verifyStackRouting(plan,g).ok)
  }
  for(const patch of [{type:1},{blind:'1-2'},{hole:18},{diameter:13},{x:NaN},{hole:0}]){
    const g=structuredClone(geometry);Object.assign(g.vias[0],patch);assert(!verifyStackRouting(plan,g).ok)
  }
  assert(!verifyStackRouting(plan,{...geometry,vias:geometry.vias.slice(1)}).ok)
  assert(!verifyStackRouting(plan,{...geometry,lines:geometry.lines.slice(1)}).ok)
})

test('切换参考地必须有近距同地网贯通孔，禁止以远孔、表贴地焊盘或其他地网替代',()=>{
  const {plan,geometry,via}=fixture()
  for(const v of [via('0V',150,150.001),via('GND',150,150),{...via('0V',150,150),copperSpan:[15,16]}])
    assert(!verifyStackRouting(plan,{...geometry,vias:[geometry.vias[0],v]}).ok)
  geometry.vias.pop()
  assert(!verifyStackRouting(plan,geometry).ok)
  const ground=pth('0V',150,150)
  assert(!verifyStackRouting(plan,{...geometry,pads:[{...ground,layer:2,hole:null,plated:false}]}).ok)
  assert(verifyStackRouting(plan,{...geometry,pads:[ground]}).ok)
  for(const maxReturnMil of [0,Infinity,NaN])assert(!verifyStackRouting(plan,{...geometry,maxReturnMil,pads:[ground]}).ok)
})

test('工艺孔壁间距按孔径计算，同网也要核对，PTH 和过孔的单边孔环分开',()=>{
  const {plan,geometry,via}=fixture()
  const spare=via('0V',100,250),second=via('0V',117.87,250)
  assert(!verifyStackRouting(plan,{...geometry,vias:[...geometry.vias,spare,second]}).ok)
  const a=pth('0V',100,250),b=pth('0V',129.71,250)
  assert(!verifyStackRouting(plan,{...geometry,pads:[a,b]}).ok)
  b.x=129.72
  assert(verifyStackRouting(plan,{...geometry,pads:[a,b]}).ok)
  for(const patch of [{w:23.8},{hole:13},{plated:false},{hole:null},{layer:2},{x:Infinity}])
    assert(!verifyStackRouting(plan,{...geometry,pads:[{...a,...patch} as PcbPad]}).ok)
})

test('排针按实际矩形、圆焊盘和孔壁分开避让，转角不能切穿方焊盘',()=>{
  const {plan,geometry}=fixture()
  const pin={...pth('PWR',100,300),shape:'RECT' as const,w:78.7,h:78.7,hole:47.244}
  const other={...pth('0V',200,300),w:78.7,h:78.7,hole:47.244}
  const line={net:'RST',layer:2,x1:40,y1:250,x2:150,y2:250,width:7}
  geometry.pads=[pin,other];geometry.lines.push(line)
  assert(verifyStackRouting(plan,geometry).ok)
  line.y1=line.y2=251.16
  assert(!verifyStackRouting(plan,geometry).ok)
  line.y1=line.y2=250;other.x=184.69
  assert(!verifyStackRouting(plan,geometry).ok)
  other.x=200;Object.assign(line,{x1:130,y1:245,x2:155,y2:270})
  assert(!verifyStackRouting(plan,geometry).ok)
})

test('外层供电网须遵守电源线宽，不能因列入供电清单绕开贯通和换层回流',()=>{
  const {plan,geometry}=fixture(4,{signalMil:7,powerMil:12})
  const tested={...geometry,supplyNets:['CLK']}
  assert(!verifyStackRouting(plan,tested).ok)
  for(const l of tested.lines)l.width=12
  assert(verifyStackRouting(plan,tested).ok)
  assert(!verifyStackRouting(plan,{...tested,vias:geometry.vias.slice(0,1)}).ok)
  for(const supplyNets of [['0V'],['CLK','CLK'],[''],['absent']])
    assert(!verifyStackRouting(plan,{...tested,supplyNets}).ok)
})

test('六层中仅连接顶层和 L3 仍占用底面，异网避让按孔壁和外径取严',()=>{
  const {plan,geometry}=fixture(6)
  geometry.lines[1].layer=16;geometry.vias.pop()
  const r=verifyStackRouting(plan,geometry);assert(r.ok)
  assert.deepEqual(r.value.returns,[])
  assert.deepEqual(r.value.antiPads.map(p=>[p.layerId,p.radiusMil]),[[15,16],[18,16]])
  const line={net:'RST',width:7,layer:2,x1:140,x2:160,y1:119.49,y2:119.49}
  geometry.lines.push(line);assert(!verifyStackRouting(plan,geometry).ok)
  line.y1=line.y2=119.5;assert(verifyStackRouting(plan,geometry).ok)
  line.net='CLK';line.y1=line.y2=116
  assert(!verifyStackRouting(plan,geometry).ok)
})

test('过孔短折线沿同层同网连续出孔，远处绕回或隔层路过不属于孔端',()=>{
  const {plan,geometry}=fixture()
  const l=geometry.lines[1]
  geometry.lines.splice(1,1,{...l,x1:162,y1:106,y2:106},{...l,x1:156,x2:162,y2:106},{...l,x2:156})
  assert(verifyStackRouting(plan,geometry).ok)
  geometry.lines.push({...l,x1:250,y1:106,y2:115},{...l,x1:250,x2:130,y1:115,y2:115})
  assert(!verifyStackRouting(plan,geometry).ok)
  geometry.lines.splice(-2);geometry.lines[2].layer=1
  assert(!verifyStackRouting(plan,geometry).ok)
})

test('同名信号分成两个独立换层区，不能借其他孔的同网标记绕过参考面切换',()=>{
  const {plan,geometry,via}=fixture(6)
  geometry.lines[1].layer=16;geometry.vias=[geometry.vias[0],via('CLK',150,280)]
  geometry.lines.push({...geometry.lines[0],layer:17,y1:280,y2:280},{...geometry.lines[1],layer:2,y1:280,y2:280})
  assert(!verifyStackRouting(plan,geometry).ok)
  geometry.vias.push(via('CLK',250,100))
  geometry.lines.push({net:'CLK',layer:2,width:7,x1:250,x2:250,y1:100,y2:280})
  const missing=verifyStackRouting(plan,geometry)
  assert(!missing.ok&&missing.issues[0].code==='STACK_RETURN')
  geometry.vias.push(via('0V',290,100))
  const result=verifyStackRouting(plan,geometry);assert(result.ok&&result.value.returns.length===1)
})

test('最小孔环下仍满足孔壁净距，登记的实测孔缺少类型或盲孔字段时拒绝',()=>{
  const {plan,geometry}=fixture(6,{viaHoleMil:0.15/0.0254,viaDiameterMil:0.25/0.0254,clearanceMil:0.15/0.0254})
  geometry.lines[1].layer=16;geometry.vias.pop()
  const v=geometry.vias[0]
  const expanded=verifyStackRouting(plan,geometry);assert(expanded.ok)
  assert(Math.abs(expanded.value.antiPads[0].radiusMil*0.0254-0.075-0.2)<1e-10)
  Object.assign(v,{id:'via1',type:0});assert(!verifyStackRouting(plan,geometry).ok)
  Object.assign(v,{blind:''});assert(verifyStackRouting(plan,geometry).ok)
})

test('底面焊盘仅阻挡相同物理层，贯通孔异网反焊盘作用于所有内层',()=>{
  const {plan,geometry}=fixture(8)
  const p:PcbPad={...pth('ADDR',80,100),w:12,h:36,hole:null,shape:'RECT',plated:false,layer:2,rotation:90}
  assert(verifyStackRouting(plan,{...geometry,pads:[p]}).ok)
  assert(!verifyStackRouting(plan,{...geometry,pads:[{...p,layer:1}]}).ok)
  assert(!verifyStackRouting(plan,{...geometry,pads:[pth('ADDR',80,100)]}).ok)
  const r=verifyStackRouting(plan,{...geometry,pads:[pth('SUP',80,220)]});assert(r.ok)
  assert.deepEqual(r.value.antiPads.filter(v=>v.source==='pad').map(v=>v.layerId),[15,18,20])
  assert.deepEqual(r.value.antiPads.filter(v=>v.source==='via'&&v.index===1).map(v=>v.layerId),[17])
})

for(const n of [4,6,8])test(`${n} 层映射保留绝对底面坐标，近地孔只能证明几何距离`,()=>{
  const {plan,geometry}=fixture(n),before=structuredClone({plan,geometry})
  const d=stackRouting(plan);assert(d.ok)
  assert.deepEqual(d.value.copperOrder,[1,...Array.from({length:n-2},(_,i)=>15+i),2])
  assert.equal(d.value.topId,1);assert.equal(d.value.bottomId,2)
  const r=verifyStackRouting(plan,geometry);assert(r.ok)
  assert.deepEqual(r.value.signalLayers.map(l=>l.layerId),n===4?[1,2]:n===6?[1,16,17,2]:[1,16,19,2])
  assert.deepEqual(r.value.returns[0].referenceIds,[15,n+12])
  assert.equal(r.value.returns[0].distanceMil,50)
  assert.equal(r.value.referenceContinuity,'UNVERIFIED');assert.equal(r.value.impedance,'UNVERIFIED')
  assert.deepEqual({plan,geometry},before)
})
