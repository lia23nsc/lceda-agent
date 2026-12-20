import {isDeepStrictEqual} from 'node:util'
import {writeFileSync,renameSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
const stages=['PROJECT','SELECT','PLACE','WIRE','REVIEW','REOPEN','VERIFIED'] as const
type Stage=typeof stages[number]
type Binding={taskId:string,revision:number,approval:string,rules:string,sources:string,seq:number,stage:Stage,
 projectId:string,sessionId:string,schematicUuid:string,pageUuid:string}
type Action={stage:Stage,target:string,digest:string}
type Intent=Action&Binding
type Receipt=Intent&{done:boolean}
export type Snapshot=Binding&{pending?:Intent,last?:Receipt,blockedAt?:string,cleanup?:boolean}
const binding=(s:Binding):Binding=>({
 taskId:s.taskId,revision:s.revision,approval:s.approval,rules:s.rules,sources:s.sources,seq:s.seq,stage:s.stage,
 projectId:s.projectId,sessionId:s.sessionId,schematicUuid:s.schematicUuid,pageUuid:s.pageUuid
})
export function nextAction(s:Snapshot,observed:Binding){
 if(!isDeepStrictEqual(binding(s),binding(observed)))throw Error('IDENTITY_MISMATCH')
 if(s.pending||s.cleanup||s.blockedAt||!stages.includes(s.stage)||s.stage==='VERIFIED')throw Error('BLOCKED')
 if(!Number.isSafeInteger(s.seq)||s.seq<0||!Number.isSafeInteger(s.revision)||s.revision<1||
   ![s.taskId,s.approval,s.rules,s.sources].every(Boolean))throw Error('STALE')
 const ids=[s.projectId,s.sessionId,s.pageUuid,s.schematicUuid]
 if(s.stage==='PROJECT'?ids.some(Boolean):!ids.every(Boolean))throw Error('IDENTITY_MISMATCH')
 return s.stage
}
export function prepare(s:Snapshot,a:Action):Snapshot{
 if(nextAction(s,s)!==a.stage||!a.target||!a.digest)throw Error('STALE')
 return {...s,pending:{...binding(s),target:a.target,digest:a.digest}}
}
export function settle(s:Snapshot,r:Receipt):Snapshot{
 if(!s.pending&&isDeepStrictEqual(s.last,r)&&s.seq===r.seq+1)return s
 const {done,...intent}=r
 if(!s.pending||typeof done!=='boolean'||!isDeepStrictEqual(intent,s.pending)||
   !isDeepStrictEqual(binding(s),binding(intent)))throw Error('WRITE_UNCERTAIN')
 const stage=done?stages[stages.indexOf(s.stage)+1]:s.stage
 if(!stage||stage==='VERIFIED'||(!done&&s.stage==='PROJECT'))throw Error('BLOCKED')
 return {...s,seq:s.seq+1,pending:undefined,last:r,stage}
}
export function reconcile(s:Snapshot,observed:Binding&{receipt:Receipt|null}){
 if(!isDeepStrictEqual(binding(s),binding(observed)))throw Error('IDENTITY_MISMATCH')
 if(!observed.receipt)throw Error('WRITE_UNCERTAIN')
 return settle(s,observed.receipt)
}
export function persist(file:string,snapshot:Snapshot){
 const temp=file+'.'+randomUUID()
 writeFileSync(temp,JSON.stringify(snapshot),{flag:'wx',flush:true})
 renameSync(temp,file)
}

import type {DesignPlan} from '../open-design.ts'
import {sensorUnused} from '../sht40.ts'
type Part=DesignPlan['parts'][number]
import {canModel,validateCanPins} from './can-live.ts'
const identities=new Map([
  [canModel,canModel],['HDR2','2.54-1*2'],
  ['SHT40-AD1B-R3','SHT40-AD1B-R3'],['HDR4','2.54-1*4'],['100nF','CC0603KRX7R9BB104'],
  ['2k','0603WAF2001T5E'],['4.7k','0603WAF4701T5E'],['10k','0603WAF1002T5E']
])
import {checkPinLabels,type Reading} from './cross.ts'
type PackageEvidence={mpn:string,reading:Reading}
function matches(part:Part,code:string,name:string,device?:PackageEvidence){
  if(device&&part.ref.startsWith('U'))return device.mpn===part.query&&part.purpose===name&&name===device.mpn
  return !!name&&identities.get(part.purpose)===name&&(part.query===code||part.query===name)
}
export function checkLibrary(parts:Part[],data:Record<string,any>,device?:PackageEvidence){
  for(const p of parts){
    const hits=data.details?.filter((d:Record<string,any>)=>matches(p,d.lcsc,d.deviceName,device))
    const pads=device&&p.ref.startsWith('U')?device.reading.pins.length:p.purpose===canModel?8:p.ref.startsWith('U')?5:p.purpose==='HDR4'?4:2
    if(hits?.length!==1||hits[0].libraryKind!=='official'||!hits[0].footprintUuid||
      hits[0].pads!==pads||!data.usable?.includes(hits[0].lcsc))throw Error('PART_MISMATCH '+p.ref)
  }
}
export function checkPlacement(part:Part,r:Record<string,any>,device?:PackageEvidence){
  if(!part||r.designator!==part.ref||!r.componentId||!matches(part,r.lcsc,r.deviceName,device)||!Array.isArray(r.pins))throw Error('PART_MISMATCH')
  if(device&&part.ref.startsWith('U'))return checkPinLabels(device.reading.pins,r.pins)
  if(part.purpose===canModel)return validateCanPins(r.pins)
  if(part.ref.startsWith('U')){
    if(sensorUnused({ref:part.ref,pins:r.pins}).length!==1)throw Error('PIN_MISMATCH EP')
  }else{
    const expected=part.purpose==='HDR4'?'1234':'12'
    if(r.pins.length!==expected.length||r.pins.map((p:{number:string,name:string})=>p.name===String(p.number)?p.name:'?').sort().join('')!==expected)
      throw Error('PIN_MISMATCH '+part.ref)
  }
}
