import assert from 'node:assert/strict'
import {analyzeLayers} from '../../lceda/pcb-layers.ts'
import {exact,parseDatum,reject,type Datum,type EvidenceIndex,type Gate} from './fact.ts'
import {requiresPairRouting} from './pcb-differential.ts'
import {auditPcbPart,type PcbSnapshot} from './pcb-transfer.ts'
import {designEvidence,type PairReview,type StackPairRule} from './pcb-stack-pair.ts'
import {verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import {digestPlan} from './run.ts'

type SourcePlan={nets:{name:string,pins:string[]}[],labels:Record<string,string>}
type Claims={rule:Datum<StackPairRule>,endpointEvidenceIds:string[],launchMaxMil:number,mode:'geometry'|'controlled'}
type Approval=Pick<Claims,'mode'|'launchMaxMil'>&{rule:StackPairRule,planSha256:string,layoutSha256:string}
type Index={approval:Approval,evidence:EvidenceIndex,review?:PairReview}
export type BoardPairV1=Claims&{version:1,planSha256:string,layoutSha256:string,stackSha256:string}

export function bindBoardPair(source:SourcePlan,placement:PcbSnapshot,seed:StackSeed,claims:Claims,index:Index):Gate<BoardPairV1>{
  const stop=(code='DIFFERENTIAL_UNVERIFIED')=>reject(code,'/pcb/pairs','research','核对整板端点、参考地与差分审批')
  try{
    const checked=verifyStackSeed(seed)
    if(!checked.ok)return checked
    const {plan}=checked.value,reading=seed.reopened
    assert(exact(claims,'rule,endpointEvidenceIds,launchMaxMil,mode'))
    const {mode,launchMaxMil,endpointEvidenceIds}=claims
    const rule=parseDatum(claims.rule,(r):r is StackPairRule=>exact(r,
      'pcbUuid,positive,negative,widthMil,gapMil,gapToleranceMil,maxSkewMil,maxUncoupledMil,layer,referenceNet,anchor,name,maxLengthMil,impedance'),
      index.evidence,'/rule')
    assert(rule.ok&&rule.value.fact.source==='rule'&&rule.value.evidenceIds.every(id=>index.evidence.get(id)!=='library'))
    const r=rule.value.fact.value
    const planSha256=digestPlan(source),layoutSha256=digestPlan(placement)
    assert.deepEqual(index.approval,{planSha256,layoutSha256,mode,launchMaxMil,rule:r})
    assert(endpointEvidenceIds.length&&new Set(endpointEvidenceIds).size===endpointEvidenceIds.length&&
      endpointEvidenceIds.every(id=>index.evidence.get(id)==='manufacturer'))
    assert(placement.unit==='mil'&&placement.projectId===seed.target.projectId&&placement.schematicUuid===seed.target.schematicUuid&&
      r.pcbUuid===placement.pcbUuid&&placement.pcbUuid===seed.target.pcbUuid)
    assert.deepEqual(placement.layers,analyzeLayers(reading.stack))
    const layer=plan.copper.find(c=>c.layerId===r.layer),ref=plan.copper.find(c=>c.layerId===layer?.referenceId)
    assert(layer&&ref&&ref.role==='ground'&&ref.net===r.referenceNet&&Math.abs(layer.position-ref.position)===1)
    assert([1,2].includes(r.layer)&&r.name.trim()&&[r.widthMil,r.gapMil,r.gapToleranceMil,r.maxSkewMil,r.maxUncoupledMil,
      r.maxLengthMil,launchMaxMil].every(n=>Number.isFinite(n)&&n>=0)&&r.widthMil>=plan.rules.signalMil&&
      r.gapMil-r.gapToleranceMil>=plan.rules.clearanceMil&&launchMaxMil>0&&launchMaxMil<=r.maxUncoupledMil&&r.maxLengthMil>0)
    const pads=new Map<string,{net:string,layer:number}>()
    for(const part of placement.parts){
      auditPcbPart(part)
      for(const pad of part.pads){
        const key=part.ref+'.'+pad.number
        assert(!pads.has(key));pads.set(key,pad)
      }
    }
    const {positive:p,negative:n}=r
    assert(new Set([p.from,p.to,n.from,n.to,r.anchor]).size===5&&new Set([p.net,n.net,r.referenceNet]).size===3)
    assert(pads.get(r.anchor)?.net===r.referenceNet&&source.nets.some(w=>w.name===r.referenceNet&&w.pins.includes(r.anchor)))
    assert(new Set(source.nets.map(w=>w.name)).size===source.nets.length)
    const active=source.nets.flatMap(w=>w.pins)
    assert(new Set(active).size===active.length)
    for(const [lane,polarity] of [[p,/^(CANH|H|D\+|DP)$/i],[n,/^(CANL|L|D-|DM)$/i]] as const){
      assert(exact(lane,'net,from,to')&&lane.net.trim())
      assert.deepEqual(source.nets.find(w=>w.name===lane.net)?.pins.slice().sort(),[lane.from,lane.to].sort())
      for(const key of [lane.from,lane.to]){
        assert(pads.get(key)?.net===lane.net&&pads.get(key)?.layer===r.layer&&polarity.test(source.labels[key]!))
      }
    }
    const functions=[p.from,n.from,p.to,n.to].map(k=>source.labels[k]!.toUpperCase())
    assert(functions.every(v=>['CANH','CANL','H','L'].includes(v))||functions.every(v=>['DP','DM','D+','D-'].includes(v)))
    for(const [key,pad] of pads)if(pad.net===p.net||pad.net===n.net)
      assert(source.nets.find(w=>w.name===pad.net)?.pins.includes(key))
    const remaining=source.nets.filter(w=>w.name!==p.net&&w.name!==n.net)
    if(requiresPairRouting(remaining.flatMap(w=>[w.name,...w.pins.map(k=>source.labels[k]!)])))return stop('DIFFERENTIAL_REQUIRED')
    if(mode!=='geometry'&&mode!=='controlled'||(mode==='controlled')!==(r.impedance!==null))return stop('DIFFERENTIAL_IMPEDANCE')
    try{designEvidence({index:index.evidence,reading},r,plan,index.review)}catch{return stop('DIFFERENTIAL_IMPEDANCE')}
    return {ok:true,value:structuredClone({version:1,...claims,planSha256,layoutSha256,
      stackSha256:digestPlan({plan,stackup:reading.stack.stackup})}),warnings:checked.warnings}
  }catch{return stop()}
}
