import {isDeepStrictEqual} from 'node:util'
import {reject,type Gate,type EvidenceIndex} from './fact.ts'
import type {PinV1} from './device.ts'
import {allocatePins,type PinResources} from './pin-resources.ts'
import {checkI2cSegment} from './i2c.ts'
import type {ArchitectureV1} from './module-graph.ts'
import {digestPlan} from './run.ts'

type Contact={number:string,role:string,linkId:string}
export type SelectedModule={nodeId:string,ref:string,candidateId:string,decisionSha256:string,pins:PinV1[],
  actual:{number:string,name:string}[],contacts:Contact[],resources?:PinResources}
type Segment=Parameters<typeof checkI2cSegment>
type Bus={capPartsPf:number[],external:Segment[0]['external'],nodes:Segment[1],pulls:Segment[2],maxHz:number}
type Index={evidence:EvidenceIndex,buses:ReadonlyMap<string,Bus>}
type Binding=Pick<SelectedModule,'nodeId'|'ref'|'candidateId'|'decisionSha256'>&{pinRoles:Omit<PinV1,'label'>[]}
export type ModuleDraftV1={version:1,architectureSha256:string,decisionDigests:string[],bindings:Binding[],
  connections:{linkId:string,role:string,members:string[]}[],unused:string[]}
const bad=(path:string)=>reject('PIN_MISMATCH',path,'proposal','核对端口、原厂脚表和接口资源')
const conductors={power:['VCC','GND'],I2C:['SDA','SCL'],SWD:['SWDIO','SWCLK'],RESET:['RESET']}
function checkBus(link:ArchitectureV1['links'][number],bus:Bus|undefined){
  const capPf=link.capPf?.fact.value,rate=link.rateHz?.fact.value
  const targets=link.endpoints.filter(e=>e.role==='target').map(e=>e.node).sort()
  if(!bus||!capPf||!rate||!Number.isFinite(bus.maxHz)||rate>bus.maxHz||rate>100000||
    !isDeepStrictEqual(targets,bus.nodes.map(n=>n.id).sort())||bus.nodes.some(n=>n.riseNs>1000)||
    bus.capPartsPf.length!==link.endpoints.length+1||bus.capPartsPf.some(c=>!Number.isFinite(c)||c<0)||
    bus.capPartsPf.reduce((a,b)=>a+b,0)>capPf)
    return reject('ELECTRICAL','/links/'+link.id,'research','核对标准模式时序、总电容与各节点')
  return checkI2cSegment({capPf,external:bus.external},bus.nodes,bus.pulls)
}
export function allocateModules(architecture:ArchitectureV1,selected:SelectedModule[],index:Index):Gate<ModuleDraftV1>{
  const bindings:Binding[]=[],unused:string[]=[],connections:ModuleDraftV1['connections']=[]
  const nodes=architecture.modules.flatMap(m=>m.nodeIds)
  if(!nodes.length||new Set(nodes).size!==nodes.length||new Set(selected.map(p=>p.ref)).size!==selected.length||
    !isDeepStrictEqual(nodes.sort(),selected.map(p=>p.nodeId).sort()))return bad('/bindings')
  for(const link of architecture.links){
    if(!Object.hasOwn(conductors,link.kind))return reject('UNSUPPORTED','/links/'+link.id,'research','尚无此接口的分配策略')
    if(link.kind==='I2C'){
      const result=checkBus(link,index.buses.get(link.id))
      if(!result.ok)return result
    }
    for(const role of conductors[link.kind as keyof typeof conductors])connections.push({linkId:link.id,role,members:[]})
  }
  for(const p of [...selected].sort((a,b)=>a.ref.localeCompare(b.ref))){
    const {ref,nodeId,candidateId,decisionSha256}=p,path='/bindings/'+nodeId
    const contacts=[...p.contacts]
    if(!/^[A-Z]+[1-9]\d*$/.test(ref)||!candidateId||!/^[a-f0-9]{64}$/.test(decisionSha256)||
      !p.pins.length||new Set(p.pins.map(a=>a.number)).size!==p.pins.length||p.actual.length!==p.pins.length)return bad(path)
    if(p.resources){
      const r=p.resources
      if(ref!==r.ref||candidateId!==r.candidate.id||!isDeepStrictEqual(r.candidate.pins,p.pins)||
        !isDeepStrictEqual(r.actual.pins,p.actual))return bad(path)
      const assigned=allocatePins(r,index.evidence)
      if(!assigned.ok)return assigned
      for(const a of assigned.value.assignments)for(const [role,number] of Object.entries(a.pins))
        contacts.push({number,role,linkId:a.id})
    }
    if(new Set(contacts.map(c=>c.number)).size!==contacts.length||contacts.some(c=>!p.pins.some(pin=>pin.number===c.number)))return bad(path)
    const pinRoles:Binding['pinRoles']=[]
    for(const pin of p.pins){
      const {number,policy,evidenceIds}=pin,key=ref+'.'+number,c=contacts.find(v=>v.number===number)
      if(!p.actual.some(a=>a.number===number&&a.name===pin.label)||!evidenceIds.length||
        evidenceIds.some(id=>index.evidence.get(id)!=='manufacturer')||policy==='pad-review')return bad(key)
      pinRoles.push({number,policy,evidenceIds,role:c?.role??pin.role})
      if(!c){
        if(policy!=='must-open'&&policy!=='allowed-open')return bad(key)
        unused.push(key);continue
      }
      const wire=connections.find(w=>w.linkId===c.linkId&&w.role===c.role)
      const link=architecture.links.find(l=>l.id===c.linkId)
      if(!wire||!link?.endpoints.some(e=>e.node===nodeId)||policy==='must-open'||
        p.contacts.includes(c)&&c.role!==pin.role&&!(pin.role==='power'&&c.role==='VCC'||pin.role==='ground'&&c.role==='GND'))return bad(key)
      wire.members.push(key)
    }
    for(const port of architecture.ports.filter(v=>v.node===nodeId)){
      const ordered=[...contacts].sort((a,b)=>a.number.localeCompare(b.number,'en',{numeric:true}))
      if(!isDeepStrictEqual(ordered.map(c=>c.role),port.pinRoles.fact.value))return bad('/ports/'+port.id)
    }
    bindings.push({ref,nodeId,candidateId,decisionSha256,pinRoles})
  }
  for(const wire of connections){
    const link=architecture.links.find(l=>l.id===wire.linkId)!
    if(wire.members.length<2||link.endpoints.some(e=>{
      const ref=bindings.find(b=>b.nodeId===e.node)?.ref
      const count=wire.members.filter(k=>k.startsWith(ref+'.')).length
      return !count||link.kind!=='power'&&count!==1
    }))return bad('/links/'+wire.linkId+'/'+wire.role)
  }
  return {ok:true,value:{version:1,architectureSha256:digestPlan(architecture),decisionDigests:bindings.map(b=>b.decisionSha256),
    bindings,connections,unused},warnings:[]}
}
