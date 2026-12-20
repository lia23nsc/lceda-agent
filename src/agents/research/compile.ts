import {exact,reject,type Gate} from './fact.ts'
import {matchIdentity,type Identity,type PinV1} from './device.ts'
import {validateWiring,parsePlan,type PinMap,type DesignPlan} from '../open-design.ts'
import type {Component} from '../circuit.ts'
import type {PinNet} from '../../lceda/schematic-netlist.ts'
export type Candidate={id:string,identity:Identity,query:string,purpose:string,source:string,pins:PinV1[]}
export type Context={candidates:Candidate[],check:(parts:Component[])=>Gate<unknown>}
type Compiled={plan:DesignPlan,wiring:{nets:PinNet[],unused:string[]},mapping:Map<string,Candidate>,parts:Component[],rules:unknown}
export function buildCandidates(request:{mpn:string},reviewed:Omit<Candidate,'id'>[]){
  if(!reviewed.some(c=>c.identity.mpn===request.mpn)||reviewed.some(c=>!c.source||!c.query||!c.pins.length))
    throw Error('缺少已核实候选')
  return [...reviewed].sort((a,b)=>a.query.localeCompare(b.query)).map((c,i)=>({...c,id:'K'+(i+1)}))
}
export function compileProposal(raw:unknown,context:Context):Gate<Compiled>{
  const bad=(path:string)=>reject('PIN_MISMATCH',path,'proposal','检查候选、位号和脚位角色')
  if(!exact(raw,'parts')||!Array.isArray(raw.parts)||!raw.parts.length||raw.parts.length>32)return bad('/parts')
  const mapping=new Map<string,Candidate>(),groups=new Map<string,string[]>(),unused:string[]=[],maps:PinMap[]=[]
  const roles=new Map<string,string>()
  for(const p of raw.parts){
    if(!exact(p,'ref,spec,pins')||typeof p.ref!=='string'||!/^[A-Z]+[1-9]\d*$/.test(p.ref)||mapping.has(p.ref)||
      !p.pins||typeof p.pins!=='object'||Array.isArray(p.pins))return bad('/parts')
    const candidates=context.candidates.filter(c=>c.id===p.spec)
    const c=candidates[0]
    if(candidates.length!==1||!c.source||Object.keys(p.pins).some(k=>!c.pins.some(pin=>pin.number===k)))return bad(p.ref)
    mapping.set(p.ref,c)
    maps.push({ref:p.ref,pins:c.pins.map(pin=>({number:pin.number,name:pin.label}))})
    for(const pin of c.pins){
      const key=p.ref+'.'+pin.number,net=(p.pins as Record<string,unknown>)[pin.number]
      if(pin.policy==='pad-review')return reject('SOURCE_UNVERIFIED',key,'research','需核对焊盘')
      if((net===undefined||net==='NC')&&pin.policy!=='connect'){unused.push(key);continue}
      if(typeof net!=='string'||net==='NC'||pin.policy==='must-open')return bad(key)
      if(pin.role!=='passive'){
        if(roles.has(pin.role)&&roles.get(pin.role)!==net)return bad(key)
        for(const [role,n] of roles)if(role!==pin.role&&n===net)return bad(key)
        roles.set(pin.role,net)
      }
      groups.set(net,[...(groups.get(net)??[]),key])
    }
  }
  const parts=raw.parts as Component[]
  const wiring={nets:[...groups].map(([name,pins])=>({name,pins})),unused}
  try{
    validateWiring(wiring,maps)
    const plan=parsePlan({title:'接口模块',modules:['接口'],questions:[],parts:[...mapping].map(([ref,c])=>({ref,query:c.query,purpose:c.purpose}))})
    const rules=context.check(parts)
    if(!rules.ok)return rules
    return {ok:true,value:{parts,wiring,plan,mapping,rules:rules.value},warnings:rules.warnings}
  }catch{return bad('/wiring')}
}
export function bindActual(compiled:Compiled,selection:{ref:string,identity:Identity}[],maps:PinMap[]){
  const bad=()=>reject('PART_MISMATCH','/actual','research','官方选型或脚表不一致')
  if(selection.length!==compiled.mapping.size||maps.length!==selection.length)return bad()
  for(const [ref,c] of compiled.mapping){
    const item=selection.find(s=>s.ref===ref),map=maps.find(m=>m.ref===ref)
    if(!item||!matchIdentity(item.identity,c.identity)||!map||map.pins.length!==c.pins.length||
      !c.pins.every(p=>map.pins.some(q=>q.number===p.number&&q.name===p.label)))return bad()
  }
  validateWiring(compiled.wiring,maps)
  return {ok:true as const,value:compiled.wiring,warnings:[]}
}
