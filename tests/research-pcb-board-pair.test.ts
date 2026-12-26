import test from 'node:test'
import assert from 'node:assert/strict'
import {analyzeLayers} from '../src/lceda/pcb-layers.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'
import {digestPlan} from '../src/agents/research/run.ts'
import {bindBoardPair} from '../src/agents/research/pcb-board-pair.ts'
import type {StackPairRule} from '../src/agents/research/pcb-stack-pair.ts'

function board(){
  const {seed}=seedFixture(6)
  const {projectId,pcbUuid,schematicUuid}=seed.target
  const nets=[{name:'A1',pins:['U1.1','J1.2']},{name:'A2',pins:['U1.2','J1.1']},{name:'GND',pins:['U1.3','J1.3']}]
  const parts=['U1','J1'].map((ref,i)=>({ref,id:ref,x:100+400*i,y:-100,rotation:0,layer:1 as const,footprintUuid:'pkg',
    bbox:{minX:80+400*i,maxX:120+400*i,minY:-200,maxY:-80},pads:[1,2,3].map(k=>({
      id:ref+'p'+k,number:String(k),x:100+400*i,y:-100-k*25,w:10,h:10,rotation:0,layer:1 as const,
      shape:'RECT' as const,plated:false,hole:null,net:nets.find(n=>n.pins.includes(ref+'.'+k))!.name}))}))
  const placement={projectId,pcbUuid,schematicUuid,unit:'mil' as const,layers:analyzeLayers(seed.reopened.stack),parts}
  const plan={nets,labels:{'U1.1':'CANH','U1.2':'CANL','J1.1':'L','J1.2':'H','J1.3':'GND','U1.3':'GND'}}
  const rule:StackPairRule={pcbUuid,name:'BUS',layer:1,positive:{from:'U1.1',to:'J1.2',net:'A1'},negative:{from:'U1.2',to:'J1.1',net:'A2'},
    referenceNet:'GND',anchor:'J1.3',maxLengthMil:600,widthMil:8,gapMil:12,gapToleranceMil:1,maxSkewMil:3,maxUncoupledMil:20,impedance:null}
  const approval={planSha256:digestPlan(plan),layoutSha256:digestPlan(placement),rule,launchMaxMil:10,mode:'geometry' as const}
  const claims={rule:{fact:{source:'rule' as const,value:rule},evidenceIds:['r']},launchMaxMil:10,endpointEvidenceIds:['e'],mode:'geometry' as const}
  return {plan,placement,seed,claims,index:{approval:structuredClone(approval),evidence:new Map([['r','derived' as const],['e','manufacturer' as const]])}}
}
test('非语义网名按端点绑定，几何实验不宣称阻抗',()=>{
  const {plan,placement,seed,claims,index}=board()
  const r=bindBoardPair(plan,placement,seed,claims,index)
  assert(r.ok)
  assert.equal(r.value.mode,'geometry')
})
test('仅网名、反接、一拖二、重复脚、错层、未知阻抗与漏第二对阻断',()=>{
  for(const change of [(b:ReturnType<typeof board>)=>b.plan.labels['U1.1']='CANL',
    (b:ReturnType<typeof board>)=>b.plan.nets[0]!.pins.push('J2.1'),
    (b:ReturnType<typeof board>)=>b.claims.rule.fact.value.negative.from='U1.1',
    (b:ReturnType<typeof board>)=>b.claims.rule.fact.value.layer=2,
    (b:ReturnType<typeof board>)=>b.claims.rule.fact.value.impedance={targetOhm:100,toleranceOhm:10,reviewSha256:'a'.repeat(64)},
    (b:ReturnType<typeof board>)=>b.plan.nets.push({name:'D+',pins:['U2.1','J2.1']}),
    (b:ReturnType<typeof board>)=>b.plan.labels['U1.1']='DP',
    (b:ReturnType<typeof board>)=>b.placement.parts[0]!.pads.push({...b.placement.parts[0]!.pads[0]!,id:'extra',number:'4'}),
    (b:ReturnType<typeof board>)=>b.index.evidence.clear()]){
    const b=board()
    change(b)
    b.index.approval.planSha256=digestPlan(b.plan)
    b.index.approval.rule=b.claims.rule.fact.value
    assert(!bindBoardPair(b.plan,b.placement,b.seed,b.claims,b.index).ok)
  }
})
