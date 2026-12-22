import {acceptsDevice,type DesignBrief} from '../design-brief.ts'
import {checkPinLabels,type Reading} from './cross.ts'
import {matchIdentity} from './device.ts'
import {reject,type Gate,type Issue} from './fact.ts'
import type {LibraryMatch} from './library-match.ts'
import type {ResearchPlan} from './plan.ts'
import {selectionReasons} from './reasons.ts'
import {matchesPackage,validQuery,type OfficialSource} from './sources.ts'

type Request={logic:string,supplyV:number,package:string}
type Evidence={reading:Reading,proof:{page:number,line:number}[][]}
type Review={source:OfficialSource,evidence:Evidence,i:number}
type Verified=Evidence & {library:LibraryMatch,sha256:string,mpn:string}
type Read=(source:OfficialSource)=>Promise<Gate<Evidence>>
type Batch=(sources:OfficialSource[])=>Promise<Gate<LibraryMatch>[]>
export type Selection={ref:string,selected:Verified,reasons:ReturnType<typeof selectionReasons>}
const names=new Map(Object.entries({与:'AND',或:'OR',异或:'XOR',同或:'XNOR',与非:'NAND',或非:'NOR'}))

/** Electrical assumptions shared by single gates and truth-table synthesis. */
export function staticRequest(brief:DesignBrief):Gate<Omit<Request,'logic'>>{
  const {inputMv,outputMv,loadMa,userGoal:g}=brief
  const packages=[...g.matchAll(/\b(?:T?SOT|SC)-?\d+-\d+\b/gi)].map(m=>m[0].toUpperCase())
  if(!inputMv||brief.conflicts.length||brief.missing.length||loadMa||outputMv||packages.length!==1||
    !/(?:同电源域|同域)/.test(g)||
    !/静态/.test(g)||!/CMOS/i.test(g)||!/轻载/.test(g)||!/推挽/.test(g)||
    /(?:非|不要|不用|禁止|不使用|排除)\s*(?:正逻辑|推挽|异或|同或|与|或|静态|同域|轻载)|负逻辑|跨域|跨电源|重载|高速|开漏|开集|三态|电平转换|±|\d\s*(?:m?A|[kMG]?Hz)\b/i.test(g))
    return reject('NEED_INPUT','/goal','user','请明确单值供电、封装及同域静态 CMOS 轻载和推挽输出条件。')
  return {ok:true,value:{supplyV:inputMv.value/1000,package:packages[0]},warnings:[]}
}

export function logicRequest(brief:DesignBrief):Gate<Request>{
  const req=staticRequest(brief),g=brief.userGoal
  if(!req.ok)return req
  const functions=[...g.matchAll(/(异或|同或|与非|或非|与|或)门|\b(X?N?OR|N?AND)\s*(?:门|gate)\b/gi)]
    .map(m=>names.get(m[1])??m[2]?.toUpperCase())
  if(functions.length!==1||!/(?:单个|单路|一个)/.test(g)||!/(?:双|两|2)输入/.test(g))
    return reject('NEED_INPUT','/goal','user','请明确单个双输入逻辑门的功能。')
  return {ok:true,value:{logic:functions[0],...req.value},warnings:[]}
}

export function qualifies(r:Reading,req:Request){
  return r.logic===req.logic&&r.drive==='push-pull'&&Number.isFinite(r.nf)&&r.nf>0&&
    r.minV>0&&r.minV<=req.supplyV&&req.supplyV<=r.maxV&&Number.isFinite(r.maxV)&&r.minV<r.maxV&&
    [...r.pins].sort().join(',')==='A,B,GND,VCC,Y'
}

const invalid=()=>reject('PART_MISMATCH','/candidates','research','待选清单、约束或原厂订货身份不一致')
function exclude(i:number,errors:Issue[]){
  return errors.map(issue=>({...issue,path:'/candidates/'+i+issue.path.replace(/^\/candidates\/\d+/,'')}))
}

/** Keep rejected alternatives traceable, even when a later step fails. */
export function withAlternatives<T>(result:Gate<T>,issues:Issue[]):Gate<T>{
  return result.ok?{...result,warnings:[...issues.map(w=>({...w,level:'warn' as const})),...result.warnings]}:
    {ok:false,issues:[...result.issues,...issues]}
}

/** A truth-table design can use any electrically qualified function present in the sources. */
export async function reviewCandidates(brief:DesignBrief,candidates:ResearchPlan['candidates'],
  req:Omit<Request,'logic'> & {logic?:string},read:Read):Promise<Gate<Review[]>>{
  const lock=brief.locks[0]?.value
  if(brief.locks.length>1||(lock?candidates.length!==1:candidates.length<2||candidates.length>4)||
    new Set(candidates.map(c=>c.query.family)).size!==candidates.length||
    new Set(candidates.map(c=>c.query.mpn)).size!==candidates.length)return invalid()
  for(const {query,source} of candidates){
    const {family,...identity}=query
    if(!validQuery(query)||lock&&identity.mpn!==lock||brief.excluded.some(f=>[family,identity.mpn].includes(f.value))||
      source.ok&&(!matchIdentity(identity,source.value.identity)||source.value.family!==family||
        !matchesPackage(req.package,source.value.order)||source.value.order.count!==5))return invalid()
  }
  const reviews:Review[]=[],issues:Issue[]=[]
  for(const [i,{source}] of candidates.entries()){
    if(!source.ok){issues.push(...exclude(i,source.issues));continue}
    const evidence=await read(source.value)
    if(!evidence.ok){
      if(evidence.issues.some(e=>e.remedy==='operator'))return withAlternatives(evidence,issues)
      issues.push(...exclude(i,evidence.issues));continue
    }
    const {reading}=evidence.value
    if(!qualifies(reading,{...req,logic:req.logic??reading.logic})){
      issues.push({code:'ELECTRICAL_MISMATCH',path:`/candidates/${i}/reading`,level:'block',remedy:'research',
        message:'功能、引脚、驱动、推荐电压或旁路条件不符',evidenceIds:[source.value.sha256]})
      continue
    }
    reviews.push({source:source.value,evidence:evidence.value,i})
  }
  return reviews.length?withAlternatives({ok:true,value:reviews,warnings:[]},issues):{ok:false,issues}
}

export async function matchCandidates(brief:DesignBrief,reviews:Review[],library:Batch):Promise<Gate<Verified[]>>{
  const issues:Issue[]=[]
  const records=await library(reviews.map(r=>r.source))
  if(records.length!==reviews.length)return invalid()
  const eligible:Verified[]=[]
  for(const [index,{source,evidence,i}] of reviews.entries()){
    const actual=records[index]
    if(!actual.ok){
      if(actual.issues.some(e=>e.remedy==='operator'))return withAlternatives(actual,issues)
      issues.push(...exclude(i,actual.issues));continue
    }
    issues.push(...exclude(i,actual.warnings))
    const row=actual.value
    if(row.mpn!==source.identity.mpn||row.manufacturer!==source.identity.manufacturer)return invalid()
    try{
      if(!acceptsDevice(brief,source.identity.mpn,row.mpn,row.lcsc)||!matchesPackage(row.package,source.order)||row.pads!==source.order.count)throw Error()
      checkPinLabels(evidence.reading.pins,row.pins)
    }catch{
      issues.push({code:'PART_MISMATCH',path:`/candidates/${i}/library`,level:'block',remedy:'research',
        message:'实际器件、封装或脚表不符',evidenceIds:[source.sha256]})
      continue
    }
    eligible.push({...evidence,library:row,sha256:source.sha256,mpn:row.mpn})
  }
  return eligible.length?withAlternatives({ok:true,value:eligible,warnings:[]},issues):{ok:false,issues}
}

export function choosePart(ref:string,eligible:Verified[],supplyV:number):Selection{
  const margin=({reading:r}:Verified)=>Math.min(supplyV-r.minV,r.maxV-supplyV)
  eligible.sort((a,b)=>margin(b)-margin(a)||a.mpn.localeCompare(b.mpn))
  const [selected]=eligible
  const reasons=selectionReasons(eligible,selected.mpn,supplyV,'未验证噪声容限、动态负载、时序和温升，限同域静态轻载实验。')
  return {ref,selected,reasons}
}

export async function selectPart(plan:ResearchPlan,read:Read,library:Batch):Promise<Gate<Selection>>{
  const {brief,ref,candidates}=plan
  const request=logicRequest(brief)
  if(!request.ok)return request
  const part=plan.design.parts.find(p=>p.ref===ref),lock=brief.locks[0]?.value
  if(!part||!/^(?:IC|U)\d+$/.test(ref)||lock&&part.query.trim().toUpperCase()!==lock)return invalid()
  const reviews=await reviewCandidates(brief,candidates,request.value,read)
  if(!reviews.ok)return reviews
  const matches=withAlternatives(await matchCandidates(brief,reviews.value,library),reviews.warnings)
  if(!matches.ok)return matches
  return {ok:true,value:choosePart(ref,matches.value,request.value.supplyV),warnings:matches.warnings}
}
