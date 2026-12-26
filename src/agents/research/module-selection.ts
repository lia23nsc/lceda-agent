import {isDeepStrictEqual} from 'node:util'
import {parseDevice,comparePins,type DeviceV1,type DocumentV1} from './device.ts'
import type {LibraryMatch} from './library-match.ts'
import {isAbsolute} from 'node:path'
import {discover,official,type Profile} from './discover.ts'
import {exact,reject,type Gate,type Issue} from './fact.ts'
import {readExternalJson} from './import-sources.ts'
import {digestPlan} from './run.ts'
import {validQuery,type SourceQuery} from './sources.ts'

type SourceSet={id:string,profiles:Profile[],catalog:SourceQuery[],documentIds:string[],policyIds:string[],expiresAtMs:number}
type Requirements={architectureSha256:string,sourceSetId:string,interface:string,minMv:number,maxMv:number,package:string|null,lock:string|null}
type Index={sets:ReadonlyMap<string,unknown>,now:number,readIndex:(url:string)=>Promise<string>,
  supports:(q:SourceQuery,r:Requirements,policies:readonly string[])=>boolean}
export type CandidateSetV1={version:1,architectureSha256:string,nodeId:string,requirementsSha256:string,
  queries:SourceQuery[],origin:'catalog'|'model'|'user',locked:boolean}
const text=(s:unknown):s is string=>typeof s==='string'&&!!s&&s===s.trim()
const strings=(v:unknown):v is string[]=>Array.isArray(v)&&v.length>0&&v.every(text)&&new Set(v).size===v.length
const missing=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','核对授权资料集、有效期、封装与独立订货行')
function validSet(s:unknown):s is SourceSet{
  if(!exact(s,'id,profiles,catalog,documentIds,policyIds,expiresAtMs')||!text(s.id)||!strings(s.documentIds)||
    !strings(s.policyIds)||!Number.isSafeInteger(s.expiresAtMs)||!Array.isArray(s.catalog)||!s.catalog.every(validQuery)||
    !Array.isArray(s.profiles)||!s.profiles.length)return false
  const owners=new Map<string,string>()
  for(const p of s.profiles){
    if(!exact(p,'manufacturer,hosts,url,format')||!text(p.manufacturer)||!strings(p.hosts)||!text(p.url)||
      !text(p.format)||!['rows','json','ti'].includes(p.format))return false
    try{if(!official(new URL(p.url),p.hosts))return false}catch{return false}
    for(const host of p.hosts){
      if(owners.has(host)&&owners.get(host)!==p.manufacturer)return false
      owners.set(host,p.manufacturer)
    }
  }
  return true
}
export function readSourceSets():Gate<ReadonlyMap<string,SourceSet>>{
  const file=process.env.WISH_RESEARCH_SOURCES_FILE
  if(!file||!isAbsolute(file))return missing('/sourceSetId')
  try{
    const raw=readExternalJson(file)
    if(exact(raw,'version,sets')&&raw.version===1&&Array.isArray(raw.sets)&&raw.sets.every(validSet)){
      const sets=new Map(raw.sets.map(s=>[s.id,s]))
      if(sets.size&&sets.size===raw.sets.length)return {ok:true,value:sets,warnings:[]}
    }
  }catch{return missing('/sources')}
  return missing('/sources')
}

export async function buildCandidateSet(nodeId:string,r:Requirements,index:Index,propose?:()=>Promise<unknown>):Promise<Gate<CandidateSetV1>>{
  const s=index.sets.get(r.sourceSetId)
  if(!validSet(s)||s.id!==r.sourceSetId||!Number.isSafeInteger(index.now)||s.expiresAtMs<=index.now)return missing('/sourceSetId')
  if(!text(nodeId)||!text(r.interface)||!/^([a-f0-9]{64})$/.test(r.architectureSha256)||
    !Number.isFinite(r.minMv)||!Number.isFinite(r.maxMv)||r.minMv<=0||r.maxMv<r.minMv||
    r.package!==null&&!text(r.package)||r.lock!==null&&(!text(r.lock)||propose))return missing('/requirements')
  const pool=new Map<string,SourceQuery>(),warnings:Issue[]=[]
  const warn=(q:SourceQuery)=>warnings.push({level:'warn',path:'/queries/'+q.mpn,code:'SOURCE_UNVERIFIED',
    evidenceIds:[...s.policyIds],message:'条件、封装或订货行未通过',remedy:'research'})
  const add=(rows:unknown)=>{
    if(!Array.isArray(rows)||!rows.every(validQuery))return false
    for(const q of rows){
      if(r.lock&&q.mpn!==r.lock)continue
      if(q.mpn.trim()===q.family.trim()||!s.profiles.some(p=>p.manufacturer===q.manufacturer)||
        r.package&&q.package.toUpperCase().replaceAll('-','')!==r.package.toUpperCase().replaceAll('-','')||
        !index.supports(q,r,s.policyIds)){warn(q);continue}
      const key=q.manufacturer.trim().toUpperCase()+'/'+q.mpn.trim().toUpperCase()
      const previous=pool.get(key)
      if(previous&&digestPlan(previous)!==digestPlan(q))return false
      pool.set(key,q)
    }
    return true
  }
  if(!add(s.catalog))return missing('/catalog')
  const min=r.lock?1:2
  let origin:CandidateSetV1['origin']=r.lock?'user':'catalog'
  if(pool.size<min&&propose){
    const rows=await propose()
    if(!Array.isArray(rows)||rows.length>4||!add(rows))return missing('/proposals')
    origin='model'
  }
  if(pool.size<min||r.lock&&pool.size!==1)return missing('/queries')
  const queries:SourceQuery[]=[],pages=new Map<string,Promise<string>>()
  for(const [,q] of [...pool].sort(([a],[b])=>a<b?-1:a>b?1:0)){
    const {manufacturer,mpn,package:pkg}=q
    const hit=await discover({manufacturer,mpn,package:pkg},s.profiles,url=>{
      if(!pages.has(url))pages.set(url,index.readIndex(url))
      return pages.get(url)!
    })
    if(hit.ok)queries.push({...q})
    else warn(q)
    if(queries.length===4)break
  }
  if(queries.length<min)return missing('/queries')
  const requirementsSha256=digestPlan({r,profiles:s.profiles,documents:s.documentIds,policies:s.policyIds,expiresAtMs:s.expiresAtMs})
  return {ok:true,value:{version:1,architectureSha256:r.architectureSha256,nodeId,requirementsSha256,queries,origin,locked:!!r.lock},warnings}
}

export type ReviewedPart={device:DeviceV1,library:LibraryMatch,documents:DocumentV1[],
  requirementsSha256:string,checkedAtMs:number,expiresAtMs:number}
type ReviewPolicy={requirementsSha256:string,ruleVersion:string,expiresAtMs:number,documents:DocumentV1[],
  library:LibraryMatch,padNumbers:string[],closed:boolean,blind:boolean}

// Only memoize an already parsed source in this process. The fresh library receipt is checked every time.
const parsedSources=new Map<string,ReviewedPart>()
export function bindReviewedPart(device:DeviceV1,documents:DocumentV1[],match:LibraryMatch,
  policy:ReviewPolicy,clock=Date.now):Gate<ReviewedPart>{
  const now=clock(),{requirementsSha256,expiresAtMs}=policy
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(expiresAtMs)||expiresAtMs<=now||
    !text(policy.ruleVersion)||!/^([a-f0-9]{64})$/.test(requirementsSha256)||policy.closed!==true||
    !isDeepStrictEqual(documents,policy.documents)||!isDeepStrictEqual(match,policy.library)||
    !isDeepStrictEqual(device.documentIds,documents.map(d=>d.id)))return missing('/review')
  const {manufacturer,mpn,package:pkg,libraryUuid,deviceUuid,symbolUuid,footprintUuid}=match
  if(![libraryUuid,deviceUuid,symbolUuid,footprintUuid].every(text)||!/^C\d+$/.test(match.lcsc)||
    !isDeepStrictEqual(device.identity,{manufacturer,mpn,package:pkg})||match.pads!==match.pins.length||
    !strings(policy.padNumbers)||!isDeepStrictEqual([...policy.padNumbers].sort(),match.pins.map(p=>p.number).sort()))
    return missing('/library')
  const pins=comparePins(device,{ref:'U',pins:match.pins})
  if(!pins.ok)return pins
  const key=digestPlan({device,documents,match,requirementsSha256,ruleVersion:policy.ruleVersion,expiresAtMs})
  const hit=policy.blind===false?parsedSources.get(key):undefined
  if(hit&&hit.checkedAtMs<=now&&now<hit.expiresAtMs)return {ok:true,value:structuredClone(hit),warnings:[]}
  const parsed=parseDevice(device,documents)
  if(!parsed.ok)return parsed
  const value={device:parsed.value,documents,library:match,requirementsSha256,checkedAtMs:now,expiresAtMs}
  if(policy.blind===false){
    if(parsedSources.size>=64)parsedSources.delete(parsedSources.keys().next().value!)
    parsedSources.set(key,structuredClone(value))
  }
  return {ok:true,value:structuredClone(value),warnings:[]}
}

export type SelectionNeeds={minMv:number,maxMv:number,limitMa:number,now:number,lock:string|null,preferred:string|null,
  package:string|null,requiredPins:string[],limits:Record<string,{relation:'le'|'ge',limit:number,unit:string}>,features:Record<string,string>}
export type Reason={field:string,relation:'le'|'ge'|'eq',limit:number|string,observed:number|string,unit:string,evidenceIds:string[]}
export type DecisionV1={version:1,nodeId:string,candidateSetSha256:string,selectedId:string,
  alternatives:{id:string,accepted:boolean,issueCodes:string[],evidenceIds:string[]}[],reasons:Reason[],ruleVersion:string}
export function validNeeds(r:SelectionNeeds){
  const reserved=['vccOperatingMinMv','vccOperatingMaxMv','currentOperatingMaxMa']
  return [r.minMv,r.maxMv,r.limitMa,r.now].every(Number.isFinite)&&r.minMv>0&&r.maxMv>=r.minMv&&r.limitMa>0&&
    Object.keys(r.features).every(k=>!reserved.includes(k)&&!Object.hasOwn(r.limits,k)&&text(r.features[k]))&&
    Object.entries(r.limits).every(([k,v])=>!reserved.includes(k)&&Number.isFinite(v.limit)&&
      ['le','ge'].includes(v.relation)&&text(v.unit)&&k.toLowerCase().endsWith(v.unit.toLowerCase()))
}
export function comparisons(r:SelectionNeeds){
  return Object.entries({...r.limits,vccOperatingMinMv:{relation:'le' as const,limit:r.minMv,unit:'mV'},
    vccOperatingMaxMv:{relation:'ge' as const,limit:r.maxMv,unit:'mV'},
    currentOperatingMaxMa:{relation:'le' as const,limit:r.limitMa,unit:'mA'},
    ...Object.fromEntries(Object.entries(r.features).map(([key,limit])=>[key,{relation:'eq' as const,limit,unit:'-'}]))})
    .sort(([a],[b])=>a.localeCompare(b)) as [string,Pick<Reason,'relation'|'limit'|'unit'>][]
}
export function chooseModulePart(set:CandidateSetV1,parts:ReviewedPart[],r:SelectionNeeds):Gate<DecisionV1>{
  if(parts.length!==set.queries.length||!strings(set.queries.map(q=>q.mpn))||set.locked!==!!r.lock||
    (set.locked?parts.length!==1:parts.length<2||parts.length>4)||!validNeeds(r))return missing('/parts')
  const alternatives:DecisionV1['alternatives']=[]
  const valid:{id:string,margin:number,extras:number|null,reasons:Reason[]}[]=[]
  for(const q of [...set.queries].sort((a,b)=>a.mpn.localeCompare(b.mpn))){
    const p=parts.find(v=>v.device.identity.mpn===q.mpn)
    if(!p||p.requirementsSha256!==set.requirementsSha256||!(p.checkedAtMs<=r.now&&r.now<p.expiresAtMs)||
      p.library.mpn!==q.mpn||p.library.package!==q.package||p.library.manufacturer!==q.manufacturer||
      p.device.identity.manufacturer!==q.manufacturer||p.device.identity.package!==q.package||
      !parseDevice(p.device,p.documents).ok||!comparePins(p.device,{ref:'U',pins:p.library.pins}).ok)return missing('/parts')
    const id=q.mpn,issueCodes:string[]=[],reasons:Reason[]=[]
    if(r.lock&&id!==r.lock||r.package&&q.package!==r.package)issueCodes.push('PART_MISMATCH')
    if(!r.requiredPins.every(pin=>p.device.pins.some(x=>x.label===pin&&x.policy==='connect')))issueCodes.push('PIN_MISMATCH')
    for(const [field,rule] of comparisons(r)){
      const datum=rule.relation==='eq'?p.device.requirements[field]:p.device.limits[field],observed=datum?.fact.value
      if(!datum||datum.fact.source!=='rule'||observed==null||
        !(rule.relation==='eq'?observed===rule.limit:rule.relation==='le'?observed<=rule.limit:observed>=rule.limit))
        issueCodes.push('ELECTRICAL/'+field)
      else reasons.push({...rule,field,observed,evidenceIds:datum.evidenceIds})
    }
    alternatives.push({id,accepted:!issueCodes.length,issueCodes,evidenceIds:p.device.evidence.map(e=>e.id)})
    if(!issueCodes.length)valid.push({id,reasons,margin:Math.min(r.minMv-p.device.limits.vccOperatingMinMv!.fact.value!,
      p.device.limits.vccOperatingMaxMv!.fact.value!-r.maxMv),extras:p.device.limits.peripheralCount?.fact.value??null})
  }
  const comparable=valid.every(v=>v.extras!==null)
  valid.sort((a,b)=>Number(b.id===r.preferred)-Number(a.id===r.preferred)||b.margin-a.margin||
    (comparable?a.extras!-b.extras!:0)||a.id.localeCompare(b.id))
  const best=valid[0]
  if(!best)return {ok:false,issues:alternatives.map(a=>({code:'ELECTRICAL',path:'/parts/'+a.id,
    level:'block',remedy:'research',message:a.issueCodes.join(', '),evidenceIds:a.evidenceIds}))}
  return {ok:true,value:{version:1,nodeId:set.nodeId,candidateSetSha256:digestPlan(set),selectedId:best.id,
    alternatives,reasons:best.reasons,ruleVersion:'selection/v1'},warnings:[]}
}
