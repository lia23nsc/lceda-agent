import test from 'node:test'
import assert from 'node:assert/strict'
import {allocateModules} from '../src/agents/research/module-compile.ts'
import type {ArchitectureV1} from '../src/agents/research/module-graph.ts'
import type {EvidenceIndex} from '../src/agents/research/fact.ts'
import {digestPlan} from '../src/agents/research/run.ts'
const evidence:EvidenceIndex=new Map([['doc','manufacturer'],['lib','library']])
const fact=(value:number)=>({fact:{source:'user' as const,value},evidenceIds:['u']})
const nodes=['s','m','a','b']
const arch:ArchitectureV1={version:1,intentSha256:'1'.repeat(64),coverage:[],order:nodes,ports:[],
  modules:nodes.map(id=>({id,nodeIds:[id],requires:[],policyIds:['power/v1']})),
  links:[{id:'v',kind:'power',rateHz:null,capPf:null,evidenceIds:['u'],endpoints:nodes.map(node=>({node,role:node==='s'?'out':'in'}))},
    {id:'bus',kind:'I2C',rateHz:fact(100000),capPf:fact(100),evidenceIds:['u'],endpoints:nodes.slice(1).map(node=>({node,role:node==='m'?'controller':'target'}))}]}
function sample(){
  const parts=nodes.map((nodeId,i)=>{
    const roles=i===0?['VCC','GND']:i===3?['SCL','SDA','VCC','GND']:['VCC','GND','SDA','SCL']
    const pins=roles.map((role,k)=>({number:String(k+1),role,label:role,policy:'connect' as const,evidenceIds:['doc']}))
    return {nodeId,ref:'U'+(i+1),candidateId:'K'+i,decisionSha256:digestPlan(i),pins,
      actual:pins.map(p=>({number:p.number,name:p.label})),contacts:pins.map(p=>({number:p.number,role:p.role,
        linkId:['GND','VCC'].includes(p.role)?'v':'bus'}))}
  })
  const pulls=[{line:'SCL' as const,ohm:4700,tolerancePct:1,railMv:3300},{line:'SDA' as const,ohm:4700,tolerancePct:1,railMv:3300}]
  const bus={capPartsPf:[20,20,20,40],external:[] as typeof pulls|null,pulls,maxHz:100000,
    nodes:['a','b'].map((id,i)=>({id,address:64+i,railMv:3300,riseNs:1000,sinkMa:3,lowMv:400}))}
  return {parts,bus}
}
test('共享标准模式 I2C 按原厂脚号跨脚序分配',()=>{
  const {parts,bus}=sample()
  const r=allocateModules(arch,parts,{evidence,buses:new Map([['bus',bus]])})
  assert(r.ok)
  assert.deepEqual(r.value.connections.find(c=>c.role==='SDA')?.members,['U2.3','U3.3','U4.2'])
})
test('重复地址、未知或过强外部上拉、伪造上升时间、脚冲突和超电容阻断',()=>{
  for(const mutate of [
    ({bus}:ReturnType<typeof sample>)=>bus.nodes[1]!.address=64,
    ({bus}:ReturnType<typeof sample>)=>bus.external=null,
    ({bus}:ReturnType<typeof sample>)=>bus.external=[{...bus.pulls[0]!,ohm:470}],
    ({bus}:ReturnType<typeof sample>)=>bus.nodes[0]!.riseNs=100000,
    ({bus}:ReturnType<typeof sample>)=>bus.capPartsPf.push(10),
    ({parts}:ReturnType<typeof sample>)=>parts[1]!.contacts[2]!.number='1']){
    const s=sample()
    mutate(s)
    assert(!allocateModules(arch,s.parts,{evidence,buses:new Map([['bus',s.bus]])}).ok)
  }
})

test('端口顺序与总线实例来自冻结事实，CAN 不套用 I2C',()=>{
  const {parts,bus}=sample(),index={evidence,buses:new Map([['bus',bus]])}
  const ports=[{id:'j',node:'s',pinRoles:{fact:{source:'user' as const,value:['VCC','GND']},evidenceIds:['u']}}]
  assert(allocateModules({...arch,ports},parts,index).ok)
  ports[0]!.pinRoles.fact.value.reverse()
  assert(!allocateModules({...arch,ports},parts,index).ok)
  const changed=structuredClone(arch)
  changed.links[1]!.kind='CAN_BUS'
  assert(!allocateModules(changed,parts,index).ok)
  const duplicate=structuredClone(arch)
  duplicate.links.push(duplicate.links[1]!)
  assert(!allocateModules(duplicate,parts,index).ok)
})
