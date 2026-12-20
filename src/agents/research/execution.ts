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
