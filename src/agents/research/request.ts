import {isDeepStrictEqual} from 'node:util'
import {exact,parseDatum,reject,type Gate,type Datum,type EvidenceIndex} from './fact.ts'
export type UserEvidence = {
  id:string, taskId:string, revision:number, path:string, value:string|number|boolean,
  origin:{kind:'span', start:number, end:number, quote:string} | {kind:'confirmation'}
}
export type RequestV1 = {
  version:1, taskId:string, revision:number, goal:string,
  kind:'i2c'|'can', target:Datum<string>, manufacturer:Datum<string>, package:Datum<string>,
  boardMv:Datum<number>, logicMv:Datum<number>, bitRate:Datum<number>,
  ports:{id:string, pins:Datum<string[]>}[],
  locks:{path:string, value:string|number|boolean, evidenceId:string}[],
  options: I2cOptions | CanOptions
}
export type I2cOptions = {
  kind:'i2c', capPf:Datum<number>, riseNs:Datum<number>, sinkMa:Datum<number>,
  lowMv:Datum<number>, external:Datum<{line:'SDA'|'SCL',ohm:number,tolerancePct:number,railMv:number}[]>,
  addresses:Datum<{nodeId:string,address:number}[]>
}
export type CanOptions = {
  kind:'can', controller:Datum<boolean>, isolated:Datum<boolean>, fd:Datum<boolean>,
  position:Datum<'end'|'middle'>, termination:Datum<'none'|'fixed'|'switchable'>,
  impedanceOhm:Datum<number>, allowedDeviationPct:Datum<number>,
  onboardTerminationPresentElsewhere:Datum<boolean>,
  startup:Datum<'normal'|'standby'>, protection:Datum<'none'|'required'>
}
export function verifySpan(goal:string,start:number,end:number,quote:string){
  return Number.isInteger(start)&&Number.isInteger(end)&&start>=0&&end>start&&end<=goal.length&&goal.slice(start,end)===quote
}
const str=(v:unknown)=>typeof v==='string'&&!!v.trim()
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>0
const pct=(v:unknown)=>typeof v==='number'&&v>=0&&v<100
const bool=(v:unknown)=>typeof v==='boolean'
const common={target:str,manufacturer:str,package:str,boardMv:num,logicMv:num,bitRate:num}
const can={controller:bool,isolated:bool,fd:bool,impedanceOhm:num,allowedDeviationPct:pct,
  onboardTerminationPresentElsewhere:bool,position:(v:unknown)=>v==='middle'||v==='end',
  termination:(v:unknown)=>v==='fixed'||v==='none'||v==='switchable',
  startup:(v:unknown)=>v==='normal'||v==='standby',protection:(v:unknown)=>v==='none'||v==='required'}
const i2c={capPf:num,riseNs:num,sinkMa:num,lowMv:num,
  external:(v:unknown)=>Array.isArray(v)&&[...v].every(x=>exact(x,'line,ohm,tolerancePct,railMv')&&
    (x.line==='SDA'||x.line==='SCL')&&num(x.ohm)&&pct(x.tolerancePct)&&num(x.railMv)),
  addresses:(v:unknown)=>Array.isArray(v)&&[...v].every(x=>exact(x,'nodeId,address')&&str(x.nodeId)&&
    typeof x.address==='number'&&Number.isInteger(x.address)&&x.address>=0&&x.address<128)&&new Set(v.map(x=>x.nodeId)).size===v.length}

export function parseRequest(raw:unknown,index:EvidenceIndex,userEvidence:readonly UserEvidence[]):Gate<RequestV1>{
  const bad=(path:string)=>reject('INPUT_INVALID',path,'user','需求或证据不一致')
  if(!exact(raw,'version,taskId,revision,goal,kind,ports,locks,options,'+Object.keys(common))||
    raw.version!==1||!str(raw.taskId)||typeof raw.revision!=='number'||!Number.isSafeInteger(raw.revision)||raw.revision<1||
    typeof raw.goal!=='string'||!raw.goal.trim()||raw.goal.length>3000||
    !Array.isArray(raw.ports)||!Array.isArray(raw.locks)||(raw.kind!=='can'&&raw.kind!=='i2c'))return bad('/')
  const opts=raw.kind==='can'?can:i2c
  if(!exact(raw.options,'kind,'+Object.keys(opts))||raw.options.kind!==raw.kind)return bad('/options')
  const fields=new Map<string,Datum<unknown>>()
  for(const [prefix,obj,rules] of [['',raw,common],['/options',raw.options,opts]] as const){
    for(const [k,check] of Object.entries(rules)){
      const path=prefix+'/'+k
      const d=parseDatum(obj[k],(v):v is unknown=>check(v),index,path)
      if(!d.ok)return d
      fields.set(path,d.value)
    }
  }
  const ids=new Set()
  for(const [i,p] of raw.ports.entries()){
    if(!exact(p,'id,pins')||!str(p.id)||ids.has(p.id))return bad('/ports/'+i)
    ids.add(p.id)
    const path='/ports/'+i+'/pins'
    const d=parseDatum(p.pins,(v):v is string[]=>Array.isArray(v)&&[...v].every(str),index,path)
    if(!d.ok)return d
    fields.set(path,d.value)
  }
  const confirmed=new Map<string,UserEvidence>()
  const seen=new Set()
  for(const e of userEvidence){
    if(!e||!exact(e,'id,taskId,revision,path,value,origin')||typeof e.path!=='string'||!str(e.id)||
      seen.has(e.id)||index.get(e.id)!=='user'||e.taskId!==raw.taskId||e.revision!==raw.revision)return bad('/evidence')
    seen.add(e.id)
    const o=e.origin
    if(!(exact(o,'kind')&&o.kind==='confirmation')&&!(exact(o,'kind,start,end,quote')&&o.kind==='span'&&
      verifySpan(raw.goal,o.start,o.end,o.quote)))return bad(e.path)
    if(confirmed.has(e.path))return reject('NEED_INPUT',e.path,'user','重复或冲突的要求')
    confirmed.set(e.path,e)
  }
  for(const [path,d] of fields){
    const visit=(p:string,v:unknown):boolean=>{
      if(v&&typeof v==='object')return Object.entries(v).every(([k,x])=>visit(p+'/'+k,x))
      const e=confirmed.get(p)
      return !!e&&e.value===v&&d.evidenceIds.includes(e.id)
    }
    if(d.fact.source==='user'&&(!visit(path,d.fact.value)||d.evidenceIds.some(id=>!seen.has(id))))return bad(path)
  }
  const locked=new Set()
  for(const l of raw.locks){
    if(!exact(l,'path,value,evidenceId')||typeof l.path!=='string'||locked.has(l.path))return bad('/locks')
    const e=confirmed.get(l.path)
    if(!e||e.id!==l.evidenceId||e.value!==l.value)return bad(l.path)
    locked.add(l.path)
  }
  for(const [path,e] of confirmed){
    const entry=[...fields].find(([p])=>path===p||path.startsWith(p+'/'))
    if(!entry||entry[1].fact.source!=='user')return bad(path)
    const [key,d]=entry
    let value=d.fact.value
    for(const k of path.slice(key.length).split('/').slice(1)){
      if(!value||typeof value!=='object'||!Object.hasOwn(value,k)||k==='length')return bad(path)
      value=(value as Record<string,unknown>)[k]
    }
    if(value!==e.value||!d.evidenceIds.includes(e.id))return bad(path)
  }
  return {ok:true,value:structuredClone(raw) as unknown as RequestV1,warnings:[]}
}

export function diffRequest(prev:RequestV1,next:RequestV1){
  const changedPaths:string[]=[],retained=new Set<string>()
  for(const k of Object.keys(prev) as (keyof RequestV1)[]){
    if(!isDeepStrictEqual(prev[k],next[k]))changedPaths.push('/'+k)
    else if(k in common)for(const id of (prev[k] as Datum<unknown>).evidenceIds)retained.add(id)
  }
  const has=(keys:string[])=>keys.some(k=>changedPaths.includes('/'+k))
  const invalidateFrom=has(['taskId','goal','kind'])?'INPUT':has(['target','manufacturer','package'])?'RESEARCH':changedPaths.length?'PLAN':null
  return {changedPaths:changedPaths.sort(),invalidateFrom,retainedEvidenceIds:invalidateFrom==='INPUT'?[]:[...retained].sort()}
}
