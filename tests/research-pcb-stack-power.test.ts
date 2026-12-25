import assert from 'node:assert/strict'
import test from 'node:test'
import {planStack,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {verifyStackRouting} from '../src/agents/research/pcb-stack-routing.ts'
import {planStackRoutes} from '../src/agents/research/pcb-stack-route-plan.ts'
import {planeIntent} from '../src/agents/research/pcb-stack-route-evidence.ts'
import {readFabArchive} from '../src/agents/research/pcb-fabrication.ts'
import {verifyStackGerber} from '../src/agents/research/pcb-stack-fabrication.ts'
import {packageData,xy,zip} from './research-pcb-fab-fixture.ts'
import {box,stackReturnFixture} from './research-pcb-stack-return-fixture.ts'

function setup(n:6|8){
  const f=stackReturnFixture(),{input,plan,observed:o,part,wire}=f
  const roles:StackInput['roles']=[{kind:'signal',reference:2},{kind:'ground'},{kind:'power',net:'SUP'}]
  if(n===8)roles.push({kind:'ground'},{kind:'ground'})
  roles.push({kind:'power',net:'SUP'},{kind:'ground'},{kind:'signal',reference:n-1})
  const request:StackInput={profile:n===6?'JLC06161H-3313':'JLC08161H-7628',ground:'RET',rules:plan.rules,roles}
  const factory=planStack(request);assert(factory.ok)
  Object.assign(plan,factory.value,{verification:'electrical'})
  const order=plan.copper.map(c=>c.layerId),{snapshot}=input.placement
  snapshot.layers={layerCount:n,copperOrder:order,activeCopper:[...order].sort((a,b)=>a-b),issue:null}
  for(const v of [...o.vias,...o.stitches])v.copperSpan=order
  const pin=part('J2',350,150,['SUP'])
  Object.assign(pin.pads[0],{layer:12,w:38,h:38,hole:18,plated:true})
  snapshot.parts.push(pin);o.lines.push(wire('j','SUP',350,410,150,12))
  const inner=plan.copper.slice(1,-1)
  o.pours=inner.map(({layerId:layer,net})=>({...o.pours[0],id:'o'+layer,layer,net:net!}))
  o.poured=inner.map(({layerId:layer,net})=>({id:'p'+layer,parent:'o'+layer,layer,
    fills:[{id:'f'+layer,fill:true,lineWidth:0,path:[box(12,12,548,368),box(179,221,221,179),
      ...net==='SUP'?[box(179,276,221,234),box(325,125,375,75)]:[box(325,175,375,125)]]}]}))
  return {...f,request,inner,order,route:()=>planStackRoutes(plan,input)}
}

for(const count of [6,8] as const)test(`${count} 层两张电源面均需接通同一供电网，外层信号各自使用相邻实铜`,()=>{
  const {input,plan,inner,order,run,route}=setup(count)
  const result=run();assert(result.ok,JSON.stringify(result))
  assert.deepEqual(result.value.powerPlanes?.map(p=>[p.layer,p.net,p.supplyIds]),[[16,'SUP',['J2p0']],[count+11,'SUP',['J2p0']]])
  assert.deepEqual(result.value.planes.map(p=>[p.layer,p.signals]),count===6?[[15,1],[18,1]]:[[15,1],[17,0],[18,0],[20,1]])
  const planned=route();assert(planned.ok,JSON.stringify(planned))
  assert.deepEqual(planned.value.geometry.copperOrder,order)
  const intent=planeIntent(plan,input)
  assert.deepEqual(intent.pours.map(p=>[p.layer,p.net]),inner.map(c=>[c.layerId,c.net]))
  assert.deepEqual(route(),planned)
})

// This fixture proves the Gerber against measured geometry only. It has no schematic or session binding.
for(const count of [6,8] as const)test(`${count} 层 Gerber 复核双电源面及同网接点，拒绝错网、换层、缺铜和焊盘篡改`,()=>{
  const {plan,input,observed,order}=setup(count),{placement}=input
  const {gerber}=packageData({placed:{placement,request:input},observed})
  const pads=placement.snapshot.parts.flatMap(p=>p.pads)
  const masks=([1,2] as const).flatMap(layer=>pads.filter(p=>p.plated||p.layer===layer)
    .map(p=>({padId:p.id,layer,solderMil:2,pasteMil:0})))
  const verify=()=>verifyStackGerber(readFabArchive(zip(gerber)),plan,input,observed,masks)
  const r=verify();assert(r.ok,JSON.stringify(r))
  assert.deepEqual(r.value.layers,order)
  const planes=r.value.report.powerPlanes!
  assert.deepEqual(planes.map(p=>[p.layer,p.net,p.supplyIds]),[[16,'SUP',['J2p0']],[count+11,'SUP',['J2p0']]])
  assert(planes.every(p=>p.solids>0))
  for(const {layer,net} of planes){
    const owner=observed.pours.find(p=>p.layer===layer)!,n=order.indexOf(layer),key=`Gerber_InnerLayer${n}.G${n}`
    owner.net='RET';assert(!verify().ok);owner.net=net
    const raw=gerber[key],wrong=gerber['Gerber_InnerLayer1.G1'].replace('InnerLayer1',`InnerLayer${n}`)
    for(const changed of [wrong,raw.replace(/G36\*[\s\S]*?G37\*/,''),raw.replace(xy(350,150)+'D03*','')]){
      assert.notEqual(changed,raw);gerber[key]=changed;assert(!verify().ok)
    }
    gerber[key]=raw
  }
  assert.deepEqual(verify(),r)
})

test('不支持分区、电源网错配、空置电源、内层信号和遗漏的差分登记，布线及回流复算均需阻断',()=>{
  for(const fault of ['power','signal','ground','split','pair','empty','orphan','span']){
    const {plan,request,input,run,route,observed:o}=setup(8)
    if(fault==='power')request.roles[2]={kind:'power',net:'SIG'}
    if(fault==='signal')request.roles[2]={kind:'signal',reference:2}
    if(fault==='ground')request.roles[2]={kind:'ground'}
    const changed=planStack(request);assert(changed.ok);Object.assign(plan,changed.value,{verification:'electrical'})
    if(fault==='split')Object.assign(input,{partitions:[{net:'SIG'}]})
    if(fault==='pair')input.differentialPairs=[{}]
    if(fault==='empty')input.supplyNets=[]
    if(fault==='orphan'){input.placement.snapshot.parts.pop();o.lines.pop()}
    if(fault==='span')o.vias[0].copperSpan=[1,15,16,17,18,2]
    if(fault!=='span')assert(!route().ok,fault)
    assert(!run().ok,fault)
  }
})

test('未挖异网孔、地孔缺少避让、供电孔被隔离、错网、漏层、孤岛和细辐条不得借另一张铜面通过',()=>{
  for(const layer of [16,19])for(const fault of ['signal','ground','power','net','layer','island','spoke']){
    const {observed:o,run}=setup(8),fills=o.poured.find(p=>p.layer===layer)!.fills,path=fills[0].path
    if(fault==='signal')path.splice(1,1)
    if(fault==='ground')path.splice(2,1)
    if(fault==='power')path.push(box(325,175,375,125))
    if(fault==='net')o.pours.find(p=>p.layer===layer)!.net='RET'
    if(fault==='layer')o.poured=o.poured.filter(p=>p.layer!==layer)
    if(fault==='island'){
      path.push(box(380,295,460,225));fills.push({id:'island',fill:true,lineWidth:0,path:[box(395,240,445,280)]})
    }
    if(fault==='spoke')fills.push({id:'tiny',fill:false,lineWidth:5.9,path:[[350,150,'L',380,150]]})
    assert(!run().ok,fault)
  }
  for(const layer of [15,17,18,20]){
    const {observed:o,run}=setup(8)
    o.poured.find(p=>p.layer===layer)!.fills[0].path.pop();assert(!run().ok)
  }
})

test('即使存在同网电源面，供电走线换层仍需近地孔及实际贯通，不能豁免回流',()=>{
  const {plan,order}=setup(6)
  const via=(net:string,y:number)=>({net,x:200,y,hole:15,diameter:30,copperSpan:order})
  const geometry={differentialPairs:[],supplyNets:['SUP'],maxReturnMil:80,pads:[],vias:[via('SUP',200)],
    lines:[{layer:1,x1:90,y1:200,x2:200,y2:200,net:'SUP',width:12},{layer:2,x1:200,y1:200,x2:290,y2:200,net:'SUP',width:12}]}
  assert(!verifyStackRouting(plan,geometry).ok)
  geometry.vias.push(via('RET',245))
  const r=verifyStackRouting(plan,geometry);assert(r.ok);assert.equal(r.value.returns.length,1)
  geometry.lines.pop();assert(!verifyStackRouting(plan,geometry).ok)
})

test('写入前拒绝只有补地孔的内层地网，以及任一已接入的电源孔铜颈不足',()=>{
  const a=setup(6)
  Object.assign(a.input.placement.snapshot.parts[2].pads[0],{layer:1,hole:null,plated:false})
  assert(!a.route().ok)
  const b=setup(8),second=b.part('J3',270,150,['SUP'])
  Object.assign(second.pads[0],{layer:12,w:38,h:38,hole:26,plated:true})
  b.input.placement.snapshot.parts.push(second)
  const ok=b.route();assert(ok.ok,JSON.stringify(ok))
  second.pads[0].hole=26.1
  assert(!b.route().ok)
})
