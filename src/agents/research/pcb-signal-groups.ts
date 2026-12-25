import {isDeepStrictEqual as same} from 'node:util'
import {exact,reject,type Gate} from './fact.ts'
import {checkSingleEnded} from './pcb-differential.ts'
import {lockDesign} from './placed.ts'
import type {SystemMatch} from './system-library.ts'
import type {SystemPlan} from './system-plan.ts'

type Request=SystemPlan['request']
export type SignalGroupInput=Pick<SystemPlan,'design'|'allocation'|'evidence'> & {
  power:Pick<SystemPlan['power'],'budget'>,
  request:Pick<Request,'ports'|'supply'|'pullupOhm'|'bootOhm'> & {mode:Pick<Request['mode'],'i2c'|'swd'|'boot'>}
}
type Signal={role:string,net:string,pins:string[]}
type Group={kind:'I2C'|'SWD'|'RESET'|'BOOT'|'POWER'|'GROUND',instance:string,signals:Signal[]}
export type SignalGroups={ground:string,supplyNets:string[],groups:Group[]}
const fail=(path:string)=>reject('SIGNAL_GROUP_MISMATCH','/signalGroups/'+path,'research','复核主控复用证据、网表、端口顺序和供电端点')

// The host has already reviewed the electrical limits. Rebind every signal to its package pin and peer.
function group({design,allocation,evidence,request:q,power:{budget}}:SignalGroupInput):Gate<SignalGroups>{
  const {compiled,library}=lockDesign(design),{assignments,part,candidate}=allocation
  const single=checkSingleEnded(compiled)
  if(!single.ok)return single
  const {ref}=part,{source}=candidate,docs=new Map(evidence.map(e=>[e.id,e]))
  if(!same(compiled.parts.find(p=>p.ref===ref),part)||!same(compiled.mapping.get(ref),candidate)||
    !same(compiled.rules,assignments)||assignments.length!==2||new Set(assignments.map(a=>a.id)).size!==2||
    docs.size!==evidence.length||q.mode.swd!==true||q.mode.boot!=='flash')return fail('allocation')
  const i2c=assignments.find(a=>a.kind==='I2C'),swd=assignments.find(a=>a.kind==='SWD')
  if(!i2c||!swd||swd.instance!=='SWD'||!['I2C1','I2C2'].includes(i2c.instance)||
    q.mode.i2c!=='auto'&&q.mode.i2c!==i2c.instance||!exact(i2c.pins,'SCL,SDA')||!exact(swd.pins,'SWDIO,SWCLK'))return fail('instance')
  const roles=new Map<string,string>(),nets=new Map<string,string>()
  for(const a of [i2c,swd]){
    if(a.group!=='DEFAULT'||!same(a.mux,{})||!a.id||a.evidenceIds.some(id=>!docs.has(id)))return fail('assignment/'+a.kind)
    for(const [role,n] of Object.entries(a.pins)){
      const field=a.instance+'/'+role,e=docs.get(source+'/'+field),pin=candidate.pins.find(p=>p.number===n)
      if(!pin||roles.has(n)||!e||e.kind!=='manufacturer'||e.documentId!==source||e.field!==field||e.locator!=='Table 5 '+pin.label||
        e.raw!==(a.kind==='SWD'?role:a.instance+'_'+role)||!a.evidenceIds.includes(e.id)||!a.evidenceIds.includes(source+'/pins/'+n))
        return fail('assignment/'+field)
      roles.set(n,role)
    }
  }
  for(const {label,number,evidenceIds} of candidate.pins){
    const fixed=/^VDD|^VBAT$/.test(label)?'VCC':/^VSS/.test(label)?'GND':['NRST','BOOT0'].includes(label)?label:undefined
    const role=fixed??roles.get(number),net=part.pins[number]
    if(!role&&net==='NC')continue
    const field='pins/'+number,e=docs.get(source+'/'+field)
    if(!role||!net||net==='NC'||fixed&&roles.has(number)||!e||e.documentId!==source||e.kind!=='manufacturer'||
      e.field!==field||e.raw!==label||!evidenceIds.includes(e.id)||nets.has(role)&&nets.get(role)!==net)return fail('pins/'+number)
    nets.set(role,net)
  }
  const wiring=new Map(compiled.wiring.nets.map(n=>[n.name,n.pins]))
  if(nets.size!==8||wiring.size!==nets.size||new Set(nets.values()).size!==nets.size||
    [...nets.values()].some(n=>!wiring.has(n)))return fail('coverage')
  const ground=nets.get('GND')!,rail=nets.get('VCC')!,[input]=budget.rails
  if(budget.rails.length!==1||budget.regulators.length||input.rail!==rail||budget.loads.length!==2||
    [...budget.loads,...budget.branches].some(b=>b.rail!==rail)||input.minMv!==q.supply.minMv||
    input.maxMv!==q.supply.maxMv||input.limitMa!==q.supply.limitMa)return fail('power')

  // Consume the required endpoints exactly once. Port positions are requested roles, not net labels.
  const need=new Set(['controller','sensor','power','debug','reset','SCL','SDA','BOOT0','NRST'])
  const ports=['power','debug','reset'] as const
  const required={power:['VCC','GND'],debug:['VCC','GND','SWDIO','SWCLK'],reset:['GND','NRST']}
  const caps:string[]=[]
  for(const p of compiled.parts){
    const d=library.get(p.ref) as SystemMatch,path='parts/'+p.ref
    const pins=[...d.pins].sort((a,b)=>Number(a.number)-Number(b.number)),values=pins.map(pin=>p.pins[pin.number])
    if(!('rating' in d)){
      if(!need.delete(d.kind)||d.sha256!==compiled.mapping.get(p.ref)!.source||!budget.loads.some(l=>l.ref===p.ref))return fail(path)
      if(d.kind==='controller'){if(p.ref!==ref)return fail(path);continue}
      const labels=pins.map(pin=>pin.name.toUpperCase()),expected=new Map([['VDD',rail],['VSS',ground],['SCL',nets.get('SCL')],['SDA',nets.get('SDA')]])
      if(labels.includes('EP'))expected.set('EP','NC')
      if(d.kind!=='sensor'||new Set(labels).size!==expected.size||labels.length!==expected.size||labels.some((s,i)=>expected.get(s)!==values[i]))return fail(path)
      continue
    }
    const r=d.rating
    if(r.kind==='header'){
      const key=ports.find(k=>same(q.ports[k].map(role=>nets.get(role)),values))
      if(!key||!need.delete(key)||!same([...q.ports[key]].sort(),required[key].sort())||
        (key==='power')!==(input.ref===p.ref)||r.count!==values.length||r.pitchMm!==q.ports.pitchMm||
        pins.some((pin,i)=>pin.number!==String(i+1)))return fail(path)
      continue
    }
    if(values.length!==2)return fail(path)
    if(r.kind==='resistor'){
      const role=['SCL','SDA','BOOT0'].find(s=>values.includes(nets.get(s)!))
      if(!role||!need.delete(role)||!values.includes(role==='BOOT0'?ground:rail)||r.ohm!==(role==='BOOT0'?q.bootOhm:q.pullupOhm))return fail(path)
    }else if(r.kind==='bypass'&&values.includes(ground)){
      if(values.includes(rail))caps.push(p.ref)
      else if(!values.includes(nets.get('NRST')!)||r.nf!==100||!need.delete('NRST'))return fail(path)
    }else return fail(path)
  }
  if(need.size||!same(caps.sort(),[...budget.caps].sort()))return fail('endpoints')
  const signal=(role:string):Signal=>{
    const net=nets.get(role)!
    return {role,net,pins:[...wiring.get(net)!].sort()}
  }
  const groups:Group[]=[{kind:'I2C',instance:i2c.instance,signals:['SCL','SDA'].map(signal)},
    {kind:'SWD',instance:swd.instance,signals:['SWDIO','SWCLK'].map(signal)},
    {kind:'RESET',instance:ref,signals:[signal('NRST')]},{kind:'BOOT',instance:ref,signals:[signal('BOOT0')]},
    {kind:'POWER',instance:input.ref,signals:[signal('VCC')]},{kind:'GROUND',instance:input.ref,signals:[signal('GND')]}]
  return {ok:true,value:{groups,ground,supplyNets:[rail]},warnings:[]}
}

/** Single-rail acquisition system. The existing single-ended and stack guards still apply. */
export function planSignalGroups(input:SignalGroupInput):Gate<SignalGroups>{
  try{return group(input)}catch{return fail('design')}
}

export function verifySignalGroups(input:SignalGroupInput,observed:unknown):Gate<SignalGroups>{
  const result=planSignalGroups(input)
  return result.ok&&!same(result.value,observed)?fail('report'):result
}
