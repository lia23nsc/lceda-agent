import type {LlmProvider} from '../../agent/types.ts'
import type {DesignBrief} from '../design-brief.ts'
import {sheetCapacity,type JsonIssue} from '../open-design.ts'
import {catalogCandidates} from './catalog.ts'
import {reject,type Gate} from './fact.ts'
import {withLibrary} from './library-session.ts'
import {compileGraph} from './logic-compile.ts'
import {synthesizeLogic,type LogicGraph,type TruthTable} from './logic-graph.ts'
import {headerRequest} from './netlist.ts'
import type {VerifiedDesign} from './placed.ts'
import {readEvidence} from './readings.ts'
import {choosePart,matchCandidates,reviewCandidates,staticRequest,withAlternatives,type Selection} from './selection.ts'
import type {SourceQuery} from './sources.ts'
import type {SupportMatch,SupportSpec} from './support-library.ts'

type Sources={queries:readonly SourceQuery[],cacheDir:string,clock?:()=>number,description?:string}
type Offline={read:Parameters<typeof reviewCandidates>[3],library:typeof withLibrary}
export type LogicPlan={graph:LogicGraph,choices:Selection[],design:VerifiedDesign,
  candidates:{mpn:string,family:string,sha256:string,logic?:string,selected:boolean}[]}

/** Model work ends before the sole read-only library session. No source bytes leave this function. */
export async function planLogic(brief:DesignBrief,table:TruthTable,sources:Sources,provider:LlmProvider,
  onIssue?:(issue:JsonIssue)=>void,offline?:Offline):Promise<Gate<LogicPlan>>{
  if(brief.locks.length)return reject('NEED_INPUT','/goal/locks','user','组合逻辑不支持整板锁定单一型号')
  const request=staticRequest(brief),headers=headerRequest(brief,table)
  if(!request.ok)return request
  if(!headers.ok)return headers
  const catalog=await catalogCandidates(sources.queries,brief,sources)
  if(!catalog.ok)return catalog
  const read=offline?.read??(s=>readEvidence(s,provider,onIssue))
  const reviews=await reviewCandidates(brief,catalog.value,request.value,read)
  if(!reviews.ok)return reviews
  const {warnings}=reviews
  const draft=await synthesizeLogic(table,reviews.value.map(r=>r.evidence.reading.logic),provider,onIssue,sources.description)
  if(!draft.ok)return withAlternatives(draft,warnings)
  const graph=draft.value,size=2*graph.gates.length+headers.value.length
  if(size>sheetCapacity)return withAlternatives(reject('SHEET_CAPACITY','/gates','user',
    `含排针与去耦共 ${size} 件，超过单页 ${sheetCapacity} 件，请缩小范围`),warnings)
  const used=new Set(graph.gates.map(g=>g.logic)),{supplyV}=request.value
  const needed=reviews.value.filter(r=>used.has(r.evidence.reading.logic))
  const library=offline?.library??withLibrary
  const result=await library<LogicPlan>(async(batch,lookup)=>{
    const matches=await matchCandidates(brief,needed,batch)
    if(!matches.ok)return matches
    warnings.push(...matches.warnings)
    const selected=new Map<string,Selection>(),choices:Selection[]=[]
    for(const [i,{logic}] of graph.gates.entries()){
      const ref='U'+(i+1)
      let choice=selected.get(logic)
      if(!choice){
        const eligible=matches.value.filter(m=>m.reading.logic===logic)
        if(!eligible.length)return reject('PART_MISMATCH','/gates/'+i,'research',logic+' 无通过库校验的器件')
        choice=choosePart(ref,eligible,supplyV)
        selected.set(logic,choice)
      }
      choices.push({...choice,ref})
    }
    const specs:SupportSpec[]=headers.value.map(({kind,pitchMm,count})=>({kind,pitchMm,count}))
    for(const c of choices)specs.push({kind:'bypass',nf:c.selected.reading.nf,supplyV})
    const support:SupportMatch[]=[],cache=new Map<string,SupportMatch>()
    for(const spec of specs){
      const key=JSON.stringify(spec)
      let part=cache.get(key)
      if(!part){
        const item=await lookup(spec)
        if(!item.ok)return item
        warnings.push(...item.warnings)
        part=item.value
        cache.set(key,part)
      }
      support.push(part)
    }
    const design=compileGraph({brief,table,graph,choices,support})
    if(!design.ok)return design
    const candidates=catalog.value.map(({query:{family,mpn},source},i)=>({family,mpn,
      sha256:source.ok?source.value.sha256:'',logic:reviews.value.find(r=>r.i===i)?.evidence.reading.logic,
      selected:choices.some(c=>c.selected.mpn===mpn)}))
    return {ok:true,value:{graph,choices,candidates,design:design.value},warnings:design.warnings}
  })
  return withAlternatives(result,warnings)
}
