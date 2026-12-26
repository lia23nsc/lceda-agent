import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {analyzeLayers} from '../../lceda/pcb-layers.ts'
import {exact,reject,type Datum,type Gate} from './fact.ts'
import {checkPairDeclaration} from './pcb-differential.ts'
import type {PairInput,PairRule} from './pcb-pair-route.ts'
import {verifyStackReadings,type StackReading} from './pcb-stack-evidence.ts'
import {verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import type {StackPlan} from './pcb-stack.ts'
import {digestPlan} from './run.ts'

export type StackPairRule=PairRule & {name:string,maxLengthMil:number,
  impedance:null|{targetOhm:number,toleranceOhm:number,reviewSha256:string}}
export type StackPairInput=Omit<PairInput,'rule'|'plane'> & {
  seed:StackSeed,reading:StackReading,pairs:unknown,rule:Datum<StackPairRule>,plane:Omit<PairInput['plane'],'layer'> & {layer:number}
}
/** Supplied by the host from an independently reviewed factory report. The operator's
 * record digest and original document digest must both be in the trusted evidence index. */
export type PairReview={document:Buffer,nowMs:number,record:{kind:'JLCPCB_DIFFERENTIAL',documentSha256:string,
  issuedMs:number,expiresMs:number,stackSha256:string,layer:1|2,referenceId:number,widthMil:number,gapMil:number,
  gapToleranceMil:number,targetOhm:number,toleranceOhm:number}}
export type PairContext={plan:StackPlan,referenceId:number,maxLengthMil:number,
  designEvidence:null|{reviewSha256:string,documentSha256:string,expiresMs:number}}

export function designEvidence({index,reading}:Pick<StackPairInput,'index'|'reading'>,r:StackPairRule,plan:StackPlan,review?:PairReview){
  const z=r.impedance
  if(z===null){assert(review===undefined);return null}
  assert(exact(z,'targetOhm,toleranceOhm,reviewSha256')&&review)
  const {document,nowMs,record:q}=review
  assert(exact(q,'kind,documentSha256,issuedMs,expiresMs,stackSha256,layer,referenceId,widthMil,gapMil,gapToleranceMil,targetOhm,toleranceOhm'))
  assert(q.kind==='JLCPCB_DIFFERENTIAL'&&digestPlan(q)===z.reviewSha256&&index.get(z.reviewSha256)==='derived')
  assert(index.get(q.documentSha256)==='manufacturer'&&Buffer.isBuffer(document)&&document.length&&
    createHash('sha256').update(document).digest('hex')===q.documentSha256)
  assert([nowMs,q.issuedMs,q.expiresMs].every(Number.isSafeInteger)&&q.issuedMs>0&&q.issuedMs<=nowMs&&nowMs<q.expiresMs)
  assert(q.stackSha256===digestPlan({plan,stackup:reading.stack.stackup})&&q.layer===r.layer&&q.referenceId===plan.copper.find(c=>c.layerId===r.layer)?.referenceId)
  assert(q.widthMil===r.widthMil&&q.gapMil===r.gapMil&&Number.isFinite(q.gapToleranceMil)&&
    q.gapToleranceMil>=r.gapToleranceMil&&q.gapToleranceMil<q.gapMil)
  assert([z.targetOhm,z.toleranceOhm,q.toleranceOhm].every(Number.isFinite)&&q.targetOhm===z.targetOhm&&
    q.toleranceOhm>0&&q.toleranceOhm<=z.toleranceOhm&&z.toleranceOhm<z.targetOhm)
  return {reviewSha256:z.reviewSha256,documentSha256:q.documentSha256,expiresMs:q.expiresMs}
}

/** Qualify the physical layer table and declaration independently of the pair geometry. */
export function checkPairContext(input:StackPairInput,review?:PairReview):Gate<PairContext>{
  try{
    const {seed,reading,snapshot,plane,rule,pairs}=input
    const approved=verifyStackSeed(seed);if(!approved.ok)return approved
    const checked=verifyStackReadings(seed.input,seed.target,seed.reopened,reading);if(!checked.ok)return checked
    const {plan}=checked.value,{target}=seed
    assert(reading.sessionId!==seed.saved.sessionId&&snapshot.projectId===target.projectId&&
      snapshot.pcbUuid===target.pcbUuid&&snapshot.schematicUuid===target.schematicUuid)
    assert.deepEqual(snapshot.layers,analyzeLayers(reading.stack))
    assert(['sggs','sgppgs','sgpggpgs'].includes(plan.copper.map(c=>c.role[0]).join(''))&&
      new Set(plan.copper.filter(c=>c.role==='power').map(c=>c.net)).size<=1)
    assert(rule.fact.source==='rule')
    const r=rule.fact.value,{name,positive,negative,maxLengthMil}=r
    const declaration=checkPairDeclaration(pairs,{name,positiveNet:positive.net,negativeNet:negative.net})
    if(!declaration.ok)return declaration
    const referenceId=plan.copper.find(c=>c.layerId===r.layer)?.referenceId
    assert(referenceId&&plane.layer===referenceId&&r.referenceNet===seed.input.ground)
    assert(r.widthMil>=plan.rules.signalMil&&r.gapMil-r.gapToleranceMil>=plan.rules.clearanceMil)
    assert(Number.isFinite(maxLengthMil)&&maxLengthMil>0)
    try{
      const evidence=designEvidence(input,r,plan,review)
      return {ok:true,value:{plan,referenceId,maxLengthMil,designEvidence:evidence},warnings:checked.warnings}
    }catch{return reject('DIFFERENTIAL_IMPEDANCE','/pcb/pairs/impedance','research',
      '需有效的板厂差分设计资料，核对原文、审核摘要、叠层、参考层、线宽间距及目标容差')}
  }catch{return reject('DIFFERENTIAL_UNVERIFIED','/pcb/pairs/stack','operator','核对实际试片身份、叠层、相邻地层和已核准的长度及净距约束')}
}
