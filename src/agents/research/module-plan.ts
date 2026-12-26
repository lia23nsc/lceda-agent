import {isDeepStrictEqual} from 'node:util'
import type {LlmProvider} from '../../agent/types.ts'
import type {JsonIssue} from '../open-design.ts'
import type {TaskV1} from './architecture.ts'
import {reject,type Gate} from './fact.ts'
import {planArchitecture,type ArchitectureV1} from './module-graph.ts'
import {chooseModulePart,readSourceSets,type SelectionNeeds} from './module-selection.ts'
import {auditDecision} from './module-audit.ts'
import {allocateModules,compileModules,type SelectedModule} from './module-compile.ts'
import {digestPlan} from './run.ts'

type Limits=Parameters<typeof compileModules>[2]
export type ModuleReview=Parameters<typeof auditDecision>[2]&{needs:SelectionNeeds}
export type Bound={selected:SelectedModule[],reviews:ReadonlyMap<string,ModuleReview>,limits:Omit<Limits,'architecture'>}
// An operator file can register data sources only. Executable adapters must come from the trusted host.
export type ModuleHost=(task:TaskV1,graph:ArchitectureV1,sourceSha256:string)=>Promise<Gate<Bound>>
export async function planModuleDesign(task:TaskV1,provider:LlmProvider,onIssue:(i:JsonIssue)=>void,
  host?:ModuleHost,clock=Date.now){
  const sources=readSourceSets()
  if(!sources.ok)return sources
  const source=sources.value.get(task.sourceSetId)
  if(!source||source.expiresAtMs<=clock())return reject('SOURCE_UNVERIFIED','/sourceSetId','operator','资料集缺失或过期')
  if(!host)return reject('SOURCE_UNVERIFIED','/parts','research','尚无已审核的原厂资料与器件库适配器')
  const sha=digestPlan(source)
  const graph=await planArchitecture(task,provider,onIssue)
  if(!graph.ok)return graph
  let bound:Gate<Bound>
  try{bound=await host(structuredClone(task),structuredClone(graph.value),sha)}
  catch{return reject('SOURCE_UNVERIFIED','/parts','research','器件资料核验未完成')}
  if(!bound.ok)return bound
  const fresh=readSourceSets()
  if(!fresh.ok||!isDeepStrictEqual(fresh.value.get(task.sourceSetId),source)||source.expiresAtMs<=clock())
    return reject('SOURCE_CONFLICT','/sourceSetId','operator','资料集在规划期间变化')
  const {reviews,selected,limits}=bound.value
  const mismatch=()=>reject('SOURCE_UNVERIFIED','/parts','research','复核当前选型、资料及库绑定')
  if(reviews.size!==selected.length||task.locks.some(l=>!selected.some(p=>
    l.path==='/locks/'+p.nodeId&&reviews.get(p.nodeId)?.needs.lock===l.value)))return mismatch()
  const rail=limits.tree.sources[0]
  if(limits.tree.sources.length!==1||!rail||(['minMv','maxMv','limitMa'] as const).some(k=>
    rail[k].fact.value!==task.claims.find(c=>c.path==='/rail/'+k)?.value))return mismatch()
  for(const p of selected){
    const review=reviews.get(p.nodeId)
    if(!review||review.needs.minMv!==rail.minMv.fact.value||review.needs.maxMv!==rail.maxMv.fact.value||
      review.parts.some(part=>part.documents.some(d=>!source.documentIds.includes(d.id)))||
      review.set.nodeId!==p.nodeId||review.set.architectureSha256!==digestPlan(graph.value)||
      review.parts.some(a=>a.expiresAtMs<=clock()||a.checkedAtMs>clock()))return mismatch()
    const decision=chooseModulePart(review.set,review.parts,review.needs)
    if(!decision.ok)return decision
    const audit=auditDecision(decision.value,review.needs,review)
    if(!audit.ok)return audit
    const part=review.parts.find(a=>a.device.identity.mpn===decision.value.selectedId)
    if(!part||p.decisionSha256!==digestPlan(decision.value)||!isDeepStrictEqual(p.pins,part.device.pins)||
      !isDeepStrictEqual(limits.library.get(p.ref),part.library))return mismatch()
  }
  const draft=allocateModules(graph.value,selected,limits.index)
  if(!draft.ok)return draft
  return compileModules(draft.value,selected,{...limits,architecture:graph.value})
}
