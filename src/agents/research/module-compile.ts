import {compileProposal,type Candidate} from './compile.ts'
import {lockDesign,type VerifiedDesign} from './placed.ts'
import {checkPowerTree,type PowerTree,type PowerCharge} from './power-tree.ts'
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
const conductors={power:['VCC','GND'],I2C:['SDA','SCL'],SWD:['SWDIO','SWCLK'],RESET:['RESET'],ALERT:['ALERT']}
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

type Bypass=Pick<PowerTree['caps'][number],'ref'|'nf'|'ratedMv'>&{
  owner:string,candidateId:string,decisionSha256:string,evidenceIds:string[]}
type Limits={bypass?:Bypass[],architecture:ArchitectureV1,index:Index,library:VerifiedDesign['library'],approved:ReadonlyMap<string,string>,tree:Omit<PowerTree,'pins'>,branches:PowerCharge[]}
export function compileModules(draft:ModuleDraftV1,selected:SelectedModule[],limits:Limits){
  const {architecture,index,library,tree,branches}=limits
  const bypass=limits.bypass??[]
  if(selected.length+bypass.length>32)return reject('UNSUPPORTED','/parts','user','当前最多 32 件')
  const replay=allocateModules(architecture,selected,index)
  if(!replay.ok)return replay
  if(!isDeepStrictEqual(draft,replay.value))return bad('/draft')
  if(architecture.links.filter(l=>l.kind==='power').length!==1||[...index.buses.values()].some(b=>b.pulls.length))
    return reject('UNSUPPORTED','/power','research','当前需要单域与已核实外部上拉，板载支路不能省略')
  const byPin=new Map<string,string>(),pins:Record<string,string>={}
  const groups=architecture.links.map((l,i)=>({linkId:l.id,kind:l.kind,
    signals:draft.connections.filter(c=>c.linkId===l.id).map(c=>{
      const net=l.kind==='power'?c.role:'L'+(i+1)+'_'+c.role
      for(const member of c.members){
        byPin.set(member,net)
        if(l.kind==='power')pins[member]=net
      }
      return {role:c.role,net,pins:[...c.members]}
    }),evidenceIds:l.evidenceIds}))
  const candidates:Candidate[]=[],parts=[],caps=[...tree.caps]
  for(const cap of bypass){
    const {ref,owner,candidateId,decisionSha256,evidenceIds,nf,ratedMv}=cap,item=library.get(ref)
    const load=selected.find(p=>p.nodeId===owner)
    if(!item||!load||!tree.loads.some(d=>d.ref===load.ref&&d.bypassNf.fact.value===nf.fact.value)||
      !/^C[1-9]\d*$/.test(ref)||item.pins.length!==2||!evidenceIds.length||
      evidenceIds.some(id=>index.evidence.get(id)!=='manufacturer')||
      limits.approved.get(decisionSha256)!==digestPlan({item,cap}))return bad('/bypass/'+ref)
    const {manufacturer,mpn,package:pkg}=item
    const terminal=(number:string)=>({fact:{source:'rule' as const,value:[number]},evidenceIds})
    const [a,b]=item.pins.map(p=>p.number)
    if(!a||!b||a===b)return bad(ref)
    caps.push({ref,rail:'VCC',pin:terminal(a),groundPin:terminal(b),nf,ratedMv})
    candidates.push({id:candidateId,identity:{manufacturer,mpn,package:pkg},query:mpn,purpose:'旁路',source:decisionSha256,
      pins:item.pins.map(p=>({number:p.number,label:p.name,role:'passive',policy:'connect',evidenceIds}))})
    parts.push({ref,spec:candidateId,pins:{[a]:'VCC',[b]:'GND'}})
    for(const signal of groups.find(g=>g.kind==='power')!.signals){
      const key=ref+'.'+(signal.role==='VCC'?a:b)
      signal.pins.push(key);pins[key]=signal.net
    }
  }
  let budget
  try{budget=checkPowerTree({...tree,pins,caps},index.evidence,branches)}catch(e){console.error('module-compile power error',e);throw e}
  if(!budget.ok)return budget
  for(const p of selected){
    const item=library.get(p.ref)
    if(!item||limits.approved.get(p.decisionSha256)!==digestPlan({item,selected:p})||!isDeepStrictEqual(item.pins,p.actual))return bad('/library/'+p.ref)
    const {manufacturer,mpn,package:pkg}=item
    const mapping=Object.fromEntries(p.pins.map(pin=>[pin.number,byPin.get(p.ref+'.'+pin.number)??'NC']))
    candidates.push({id:p.candidateId,identity:{manufacturer,mpn,package:pkg},query:mpn,purpose:p.nodeId,
      source:p.decisionSha256,pins:p.pins.map(pin=>({...pin,role:mapping[pin.number]==='NC'?pin.role:mapping[pin.number]!}))})
    parts.push({ref:p.ref,spec:p.candidateId,pins:mapping})
  }
  const result=compileProposal({parts},{candidates,check:()=>budget})
  if(!result.ok)return result
  const {nets,unused}=result.value.wiring
  const expected=groups.flatMap(g=>g.signals)
  if(nets.length!==expected.length||!isDeepStrictEqual([...unused].sort(),[...draft.unused].sort())||
    expected.some(s=>!isDeepStrictEqual(nets.find(n=>n.name===s.net)?.pins.slice().sort(),[...s.pins].sort())))return bad('/nets')
  try{
    const design=lockDesign({compiled:result.value,library})
    const modules=architecture.modules.map(m=>({id:m.id,refs:[...selected.filter(p=>m.nodeIds.includes(p.nodeId)).map(p=>p.ref),...bypass.filter(c=>m.nodeIds.includes(c.owner)).map(c=>c.ref)]}))
    return {ok:true as const,value:{version:1 as const,architectureSha256:draft.architectureSha256,draftSha256:digestPlan(draft),
      design,modules,budget:budget.value,groups},warnings:budget.warnings}
  }catch{return bad('/design')}
}
