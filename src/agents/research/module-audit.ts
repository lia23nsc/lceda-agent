import {isDeepStrictEqual} from 'node:util'
import {comparePins,parseDevice} from './device.ts'
import {reject,type Gate} from './fact.ts'
import {validNeeds,comparisons,type CandidateSetV1,type SelectionNeeds,type DecisionV1,type ReviewedPart} from './module-selection.ts'
import {digestPlan} from './run.ts'

// The source index belongs to the host. Never accept a copy supplied with the decision.
type SourceIndex={set:CandidateSetV1,parts:ReviewedPart[],sha256:string}
export function auditDecision(decision:unknown,req:SelectionNeeds,{set,parts,sha256}:SourceIndex):Gate<true>{
  const fail=()=>reject('SOURCE_UNVERIFIED','/decision','research','核对候选全集、独立资料与比较依据')
  if(!validNeeds(req)||sha256!==digestPlan({set,parts,req})||parts.length!==set.queries.length||
    set.locked!==!!req.lock||(set.locked?parts.length!==1:parts.length<2||parts.length>4)||
    new Set(parts.map(p=>p.device.identity.mpn)).size!==parts.length)return fail()
  const alternatives:DecisionV1['alternatives']=[]
  const accepted:ReviewedPart[]=[]
  for(const p of [...parts].sort((a,b)=>a.device.identity.mpn.localeCompare(b.device.identity.mpn))){
    const d=p.device,id=d.identity.mpn,issueCodes:string[]=[]
    if(!set.queries.some(q=>q.mpn===id&&q.package===d.identity.package&&q.manufacturer===d.identity.manufacturer)||
      p.requirementsSha256!==set.requirementsSha256||!(p.checkedAtMs<=req.now&&req.now<p.expiresAtMs)||
      !parseDevice(d,p.documents).ok||!comparePins(d,{ref:'U',pins:p.library.pins}).ok||
      p.library.mpn!==id||p.library.package!==d.identity.package||p.library.manufacturer!==d.identity.manufacturer)return fail()
    if(req.lock&&id!==req.lock||req.package&&req.package!==d.identity.package)issueCodes.push('PART_MISMATCH')
    const pins=new Set(d.pins.filter(pin=>pin.policy==='connect').map(pin=>pin.label))
    if(req.requiredPins.some(pin=>!pins.has(pin)))issueCodes.push('PIN_MISMATCH')
    for(const [field,{relation,limit}] of comparisons(req)){
      const datum=relation==='eq'?d.requirements[field]:d.limits[field]
      const v=datum?.fact.value
      if(datum?.fact.source!=='rule'||v==null||(relation==='eq'?v!==limit:relation==='ge'?v<limit:v>limit))
        issueCodes.push('ELECTRICAL/'+field)
    }
    alternatives.push({id,issueCodes,accepted:issueCodes.length===0,evidenceIds:d.evidence.map(e=>e.id)})
    if(!issueCodes.length)accepted.push(p)
  }
  const margin=({device:{limits:l}}:ReviewedPart)=>Math.min(l.vccOperatingMaxMv!.fact.value!-req.maxMv,
    req.minMv-l.vccOperatingMinMv!.fact.value!)
  const preferred=accepted.filter(p=>p.device.identity.mpn===req.preferred)
  const pool=preferred.length?preferred:accepted
  const best=Math.max(...pool.map(margin))
  let tied=pool.filter(p=>margin(p)===best)
  const count=(p:ReviewedPart)=>p.device.limits.peripheralCount?.fact.value
  if(accepted.every(p=>count(p)!=null)){
    const least=Math.min(...tied.map(p=>count(p)!))
    tied=tied.filter(p=>count(p)===least)
  }
  const winner=tied[0]?.device
  if(!winner)return fail()
  const reasons=comparisons(req).map(([field,rule])=>{
    const datum=(rule.relation==='eq'?winner.requirements:winner.limits)[field]!
    return {...rule,field,observed:datum.fact.value,evidenceIds:datum.evidenceIds}
  })
  return isDeepStrictEqual(decision,{version:1,nodeId:set.nodeId,candidateSetSha256:digestPlan(set),
    selectedId:winner.identity.mpn,alternatives,reasons,ruleVersion:'selection/v1'})?{ok:true,value:true,warnings:[]}:fail()
}
