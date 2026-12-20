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

import {checkBus,type DeviceFacts,type BusLimits} from '../bus.ts'
import {checkI2cSegment} from './i2c.ts'
import {checkPower} from './power.ts'

// Reviewed subset of the existing bus catalog. No silent substitution.
export function compileSensor(raw:unknown,limits:BusLimits,facts:DeviceFacts,address=0x44){
  if(!Array.isArray(raw))throw Error('缺少元件')
  const parts:Component[]=raw
  const checked=checkBus(parts,limits,facts)
  const railMv=limits.volts*1000
  const pulls=parts.filter(p=>p.ref.startsWith('R')).map(p=>{
    const line=Object.values(p.pins).find(v=>v!=='VCC')
    if(line!=='SDA'&&line!=='SCL')throw Error('上拉接线错误')
    return {line:line as 'SDA'|'SCL',ohm:parseFloat(p.spec)*1000,tolerancePct:1,railMv}
  })
  const bus=checkI2cSegment({capPf:limits.capPf,external:[]},[{id:facts.model,address,railMv,
    riseNs:limits.riseNs,sinkMa:limits.sinkMa,lowMv:limits.lowV*1000}],pulls)
  if(!bus.ok)throw Error(bus.issues[0].message)
  const chip=parts.find(p=>p.spec===facts.model)!
  const pin=(name:string)=>Object.keys(facts.labels).find(n=>facts.labels[Number(n)]===name)!
  const caps=parts.filter(p=>p.ref.startsWith('C')).map(p=>{
    if(p.spec!=='100nF')throw Error('仅已核定的 100nF 电容可用')
    return {ref:p.ref,rail:'VCC',ground:'GND',nf:100,ratedMv:50000}
  })
  const power=checkPower({VCC:railMv},[{ref:chip.ref,pin:pin('VDD'),groundPin:pin('VSS'),rail:'VCC',
    minMv:facts.minV*1000,maxMv:facts.maxV*1000,bypassNf:facts.bypassNF,count:1}],
    {pins:Object.fromEntries(Object.entries(chip.pins).map(([n,v])=>[chip.ref+'.'+n,v])),caps})
  if(!power.ok)throw Error(power.issues[0].message)
  return {...checked,parts,bus:bus.value,power:power.value}
}

import {checkCanNode} from './can.ts'
type CanData=Parameters<typeof checkCanNode>
export type CanContext={
  request:CanData[0],host:CanData[1],chip:CanData[2],candidates:Candidate[],port:string[],
  startup:string,bypassNf:number,capacitors:Record<string,{nf:number,ratedMv:number}>,
  resistors:Record<string,{ohm:number,tolerancePct:number}>
}
// Candidate pin roles are normalized from the reviewed package and connector contract.
export function compileCan(raw:unknown,ctx:CanContext){
  return compileProposal(raw,{candidates:ctx.candidates,check(parts){
    const fail=()=>reject('ELECTRICAL','/parts','proposal','检查收发器、接口次序、供电与终端')
    const devices=parts.filter(p=>p.ref.startsWith('U')),ports=parts.filter(p=>p.ref.startsWith('J'))
    if(devices.length!==1||ports.length!==1||ctx.chip.vio!==null)return fail()
    const [u]=devices,[j]=ports
    const signals=['TX','RX','H','L','VCC','GND']
    if(ctx.port.length!==signals.length||!signals.every(s=>ctx.port.includes(s))||
      ctx.port.some((s,i)=>j.pins[i+1]!==s)||Object.keys(j.pins).length!==signals.length)return fail()
    const chip=ctx.candidates.find(c=>c.id===u.spec)!
    const pin=(role:string)=>chip.pins.find(p=>p.role===role)?.number
    if(!signals.every(s=>pin(s)&&u.pins[pin(s)!]===s)||chip.pins.some(p=>!signals.includes(p.role)&&p.policy!=='must-open'))return fail()
    const caps=[],termination=[]
    for(const p of parts){
      if(p===u||p===j)continue
      const pair=Object.values(p.pins)
      if(pair.length!==2)return fail()
      if(p.ref.startsWith('C')&&Object.hasOwn(ctx.capacitors,p.spec)&&pair.includes('GND')&&pair.includes('VCC')){
        caps.push({...ctx.capacitors[p.spec],ref:p.ref,rail:'VCC',ground:'GND'})
      }else if(p.ref.startsWith('R')&&Object.hasOwn(ctx.resistors,p.spec)){
        termination.push({...ctx.resistors[p.spec],a:pair[0],b:pair[1]})
      }else return fail()
    }
    const power=checkPower({VCC:ctx.request.boardMv},[{ref:u.ref,pin:pin('VCC')!,groundPin:pin('GND')!,
      rail:'VCC',minMv:ctx.chip.minMv,maxMv:ctx.chip.maxMv,bypassNf:ctx.bypassNf,count:1}],
      {pins:Object.fromEntries(Object.entries(u.pins).map(([k,v])=>[u.ref+'.'+k,v])),caps})
    if(!power.ok)return power
    const net=(role:string)=>u.pins[pin(role)!]
    return checkCanNode(ctx.request,ctx.host,ctx.chip,{txd:net('TX'),rxd:net('RX'),canh:net('H'),canl:net('L'),
      ground:net('GND'),startup:ctx.startup,termination})
  }})
}
