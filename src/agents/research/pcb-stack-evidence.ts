import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {reject,type Gate} from './fact.ts'
import {planStack,verifyStack,type StackInput,type StackPlan} from './pcb-stack.ts'
import {planStackChanges,type PhysicalReading} from './pcb-stack-source.ts'
import {digestPlan} from './run.ts'

type Target={projectId:string,pcbUuid:string}
export type StackReading=PhysicalReading & Target & {sessionId:string}
type Documents=ReadonlyMap<string,Buffer>
type MatchedStack={plan:StackPlan,receiptSha256:string,referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'}

/** Use the reviewed factory snapshots by digest. The rendered order row and the generic Dk table have distinct sources. */
export function verifyStackDocuments(input:StackInput,documents:Documents):Gate<{profileLine:number,plan:StackPlan}>{
  const checked=planStack(input)
  if(!checked.ok)return checked
  const plan=checked.value
  let profileLine=0
  for(const [i,{sha256}] of plan.sources.entries()){
    const raw=typeof documents?.get==='function'?documents.get(sha256):undefined
    if(!Buffer.isBuffer(raw)||createHash('sha256').update(raw).digest('hex')!==sha256)
      return reject('STACK_DOCUMENT',`/sources/${i}`,'research','缺少经核准的板厂原始资料或文件摘要不符',[sha256])
    if(i===0){
      const lines=raw.toString('utf8').split(/\r?\n/),marker=`编号：${plan.order.profile}(`
      profileLine=lines.findIndex(line=>line.includes(marker))+1
      if(!profileLine||lines.filter(line=>line.includes(marker)).length!==1)
        return reject('STACK_DOCUMENT','/profile','research','需唯一的订货叠层表',[sha256])
    }
  }
  return {ok:true,value:{profileLine,plan},warnings:checked.warnings}
}

/** The host obtains both snapshots under live project and PCB guards. A preview has no session or source receipt. */
export function verifyStackReadings(input:StackInput,target:Target,saved:StackReading,reopened:StackReading):Gate<MatchedStack>{
  if(![target?.projectId,target?.pcbUuid,saved?.sessionId,reopened?.sessionId].every(s=>typeof s==='string'&&s.trim()===s&&s)||
    saved.sessionId===reopened.sessionId||[saved,reopened].some(r=>r.projectId!==target.projectId||r.pcbUuid!==target.pcbUuid))
    return reject('STACK_IDENTITY','/stack','operator','需同一工程和 PCB 在保存、独立重开时的两次回执')
  function inspect(stage:string,reading:StackReading):Gate<StackPlan>{
    const checked=verifyStack(input,reading.stack)
    const match=checked.ok?planStackChanges(input,reading):checked
    if(!match.ok)return {ok:false,issues:match.issues.map(i=>({...i,path:`/${stage}${i.path}`}))}
    if(match.value.changes.length)return reject('STACK_SOURCE',`/${stage}/phys`,'operator','物理行仍需更正')
    return checked
  }
  const first=inspect('saved',saved)
  if(!first.ok)return first
  const result=inspect('reopened',reopened)
  if(!result.ok)return result
  if(!isDeepStrictEqual(saved.stack.stackup,reopened.stack.stackup))
    return reject('STACK_DRIFT','/reopened/stackup','operator','重开后的物理叠层与保存时不一致')
  const plan=result.value,receiptSha256=digestPlan({plan,saved,reopened})
  return {ok:true,value:{plan,receiptSha256,referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'},warnings:result.warnings}
}

/** Positive result binds the selected factory documents to two reads of the same physical layer table. */
export function verifyStackEvidence(input:StackInput,documents:Documents,target:Target,saved:StackReading,reopened:StackReading){
  const factory=verifyStackDocuments(input,documents)
  if(!factory.ok)return factory
  const result=verifyStackReadings(input,target,saved,reopened)
  if(!result.ok)return result
  return {...result,value:{...result.value,profileLine:factory.value.profileLine}}
}
