import assert from 'node:assert/strict'
import test from 'node:test'
import {planStack,type StackPlan} from '../src/agents/research/pcb-stack.ts'
import {planStackRoutes,type StackRouteInput} from '../src/agents/research/pcb-stack-route-plan.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'

function fixture(){
  const factory=planStack({profile:'JLC04161H-7628',ground:'RET',roles:[{kind:'signal',reference:2},{kind:'ground'},
    {kind:'ground'},{kind:'signal',reference:3}],rules:{via:'through',finish:'ENIG',signalMil:7,powerMil:12,groundMil:10,
      clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:15,viaDiameterMil:30}})
  assert(factory.ok)
  const plan:StackPlan={...factory.value,verification:'electrical'}
  function part(ref:string,x:number,y:number,nets:string[],layer:1|2=1):PcbPart{
    return {ref,id:ref,x,y,rotation:0,layer,footprintUuid:'f'+ref,
      bbox:{minX:x-20,minY:y-20,maxX:x+20,maxY:y+20+50*(nets.length-1)},
      pads:nets.map((net,i)=>({number:String(i+1),id:ref+'p'+i,net,x,y:y+i*50,w:20,h:20,rotation:0,layer,
        shape:'RECT',hole:null,plated:false}))}
  }
  const parts=[part('U1',300,100,['SUP','RET','SIG']),part('C1',385,100,['SUP','RET']),
    part('R1',60,200,['SIG'],2),part('P1',180,200,['SIG'])]
  Object.assign(parts[3].pads[0],{layer:12,w:38,h:38,hole:18,plated:true})
  const input:StackRouteInput={placement:{snapshot:{parts,projectId:'proj',schematicUuid:'sch',pcbUuid:'pcb',unit:'mil',
    layers:{layerCount:4,activeCopper:[1,2,15,16],copperOrder:[1,15,16,2],issue:null}},moves:[],ports:[],keepouts:[],thermal:[],checks:[],
    capacitors:[{supply:'SUP',ground:'RET',powerPins:['U1.1','C1.1'],returnPins:['U1.2','C1.2'],maxMm:4}]},
    board:{minX:0,minY:0,maxX:450,maxY:340,marginMil:20,gapMil:8,maxBypassMm:4,minThermalMm:10},
    supplyNets:['SUP'],differentialPairs:[],maxReturnMil:80,minNeckMil:6}
  return {input,plan,factory:factory.value}
}

test('四层入口拒绝沿用旧双面证据、反序叠层、工厂预览和差分登记缺失',()=>{
  const {input,plan,factory}=fixture(),layers=input.placement.snapshot.layers
  assert(!planStackRoutes(factory,input).ok)
  for(const changed of [{layerCount:2,activeCopper:[1,2],copperOrder:[1,2]},
    {copperOrder:[1,16,15,2]},{activeCopper:[1,2,15]},{issue:'unknown'}]){
    input.placement.snapshot.layers={...layers,...changed};assert(!planStackRoutes(plan,input).ok)
  }
  input.placement.snapshot.layers=layers
  for(const differentialPairs of [[{name:'pair'}],undefined])
    assert(!planStackRoutes(plan,{...input,differentialPairs} as StackRouteInput).ok)
})

test('显式供电网与去耦分组双向核对，不能遗漏或将普通信号加入电源网',()=>{
  const {input,plan}=fixture()
  for(const supplyNets of [[],['SUP','SUP'],['RET'],['SIG'],['SUP','SIG'],undefined])
    assert(!planStackRoutes(plan,{...input,supplyNets} as StackRouteInput).ok)
  input.placement.capacitors[0].ground='OTHER';assert(!planStackRoutes(plan,input).ok)
})

test('排针贯穿两面换参考地也要就近补孔，限制过小或铜颈太大时拒绝',()=>{
  const {input,plan}=fixture(),before=structuredClone(input)
  const result=planStackRoutes(plan,input);assert(result.ok)
  const {route,stitches,geometry}=result.value
  assert.equal(route.vias.length,0);assert.equal(stitches.length,1)
  assert.equal(geometry.returns.length,1);assert.equal(geometry.returns[0].source,'pad')
  assert.deepEqual(geometry.returns[0].referenceIds,[15,16]);assert(geometry.returns[0].distanceMil<=80)
  assert.equal(stitches[0].net,'RET');assert.deepEqual(stitches[0].copperSpan,[1,15,16,2])
  assert.equal(geometry.referenceContinuity,'UNVERIFIED');assert.equal(geometry.impedance,'UNVERIFIED')
  assert(!planStackRoutes(plan,{...input,maxReturnMil:30}).ok)
  assert(!planStackRoutes(plan,{...input,minNeckMil:8}).ok)
  assert.deepEqual(planStackRoutes(plan,input),result);assert.deepEqual(input,before)
})

test('真实底面绝对坐标、顶面去耦、贯通跨度及网类线宽由候选逐一保留',()=>{
  const {input,plan}=fixture();input.placement.snapshot.parts.pop()
  const result=planStackRoutes(plan,input);assert(result.ok)
  const {route,stitches,geometry}=result.value
  assert.equal(route.vias.length,1);assert.equal(stitches.length,1)
  assert.deepEqual(route.vias[0].copperSpan,[1,15,16,2]);assert.deepEqual(geometry.copperOrder,[1,15,16,2])
  assert.equal(geometry.returns[0].source,'via');assert.equal(route.loops.length,1)
  assert.equal(route.exits.diagonal.length+route.exits.unknown,0)
  assert(route.lines.some(l=>l.layer===2&&(l.x1===60&&l.y1===200||l.x2===60&&l.y2===200)))
  assert(route.lines.every(l=>[1,2].includes(l.layer)&&l.width===(l.net==='SUP'?12:l.net==='RET'?10:7)))
})
