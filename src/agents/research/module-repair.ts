import {exact,reject,type Gate,type Issue} from './fact.ts'
import {digestPlan} from './run.ts'
import {isDeepStrictEqual} from 'node:util'

const fields=['candidate','address','instance','optionalValue'] as const
type Field=typeof fields[number]
type Values=Record<string,Partial<Record<Field,string|number>>>
type Hashes=Record<string,string>
type Problem={id:string,nodeId:string,field:Field,options:(string|number)[],code:string,remedy:Issue['remedy']}
export type RepairState={revision:number,taskSha256:string,remaining:number,values:Values,
  dependencies:Record<string,string[]>,hashes:Hashes,issues:Problem[]}
const fail=()=>reject('INPUT_INVALID','/patch','operator','核对提案版本、问题和未锁选项')
const sha=(v:string)=>/^[a-f0-9]{64}$/.test(v)
const code=new Set(['ELECTRICAL','PIN_MISMATCH','PART_MISMATCH','PLAN_INVALID'])
export function repairPrompt(state:RepairState){
  const {remaining,revision,issues}=state
  if(remaining!==1)return reject('CALL_BUDGET','/patch','operator','已无纠正额度')
  if(!sha(state.taskSha256)||!Number.isSafeInteger(revision)||revision<1||revision>=Number.MAX_SAFE_INTEGER||
    !issues.length||new Set(issues.map(i=>i.id)).size!==issues.length)return fail()
  for(const i of issues){
    if(!exact(i,'id,nodeId,field,options,code,remedy')||i.remedy!=='proposal'||!code.has(i.code)||
      !/^I[1-9]\d{0,2}$/.test(i.id)||!fields.includes(i.field)||!Object.hasOwn(state.values,i.nodeId)||
      !/^[a-z][a-z_-]*[0-9]{0,2}$/i.test(i.nodeId)||!Object.hasOwn(state.values[i.nodeId]!,i.field)||
      !i.options.length||i.options.some(v=>i.field==='address'?typeof v!=='number'||!Number.isInteger(v)||v<0||v>127:
        i.field==='optionalValue'?typeof v!=='number'||!Number.isFinite(v)||v<=0:
        typeof v!=='string'||!(i.field==='candidate'?/^K[1-9]\d{0,2}$/:/^B[1-9]\d{0,2}$/).test(v)))return fail()
  }
  return {ok:true as const,value:{version:1,baseSha256:digestPlan(state),revision,remaining,issues:structuredClone(issues)},warnings:[]}
}

/** Caller owns the task-wide request budget. A failed attempt is terminal and grants no new call. */
export function repairModules(state:RepairState,raw:unknown,rebuildAndAudit:(values:Values,affected:string[])=>Gate<Hashes>):Gate<RepairState>{
  const prompt=repairPrompt(state)
  if(!prompt.ok)return prompt
  if(!exact(raw,'version,baseSha256,revision,issueIds,edits')||raw.version!==1||raw.revision!==state.revision||
    raw.baseSha256!==prompt.value.baseSha256||!Array.isArray(raw.issueIds)||
    !isDeepStrictEqual([...raw.issueIds].sort(),state.issues.map(i=>i.id).sort())||
    !Array.isArray(raw.edits)||!raw.edits.length||raw.edits.length>4)return fail()
  const next=structuredClone(state),affected=new Set<string>(),paths=new Set<string>()
  for(const edit of raw.edits){
    if(!exact(edit,'nodeId,field,value'))return fail()
    const issue=state.issues.find(i=>i.nodeId===edit.nodeId&&i.field===edit.field)
    if(!issue)return fail()
    const {nodeId,field,options}=issue,path=nodeId+'/'+field
    const value=options.find(v=>v===edit.value)
    if(value===undefined||paths.has(path)||state.values[nodeId]![field]===value)return fail()
    paths.add(path);affected.add(nodeId);next.values[nodeId]![field]=value
  }
  for(const id of affected){
    if(!Object.hasOwn(state.dependencies,id)||!Object.hasOwn(state.hashes,id))return fail()
    for(const dependent of state.dependencies[id]!)affected.add(dependent)
  }
  const result=rebuildAndAudit(structuredClone(next.values),[...affected].sort())
  if(!result.ok)return result
  const hashes=result.value
  if(!isDeepStrictEqual(Object.keys(hashes).sort(),Object.keys(state.hashes).sort())||
    isDeepStrictEqual(hashes,state.hashes)||Object.entries(hashes).some(([k,v])=>!sha(v)||!affected.has(k)&&v!==state.hashes[k]))return fail()
  return {ok:true,value:{...next,revision:state.revision+1,remaining:0,issues:[],hashes:structuredClone(hashes)},warnings:result.warnings}
}
