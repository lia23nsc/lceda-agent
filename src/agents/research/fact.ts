import type {Fact} from '../../agent/workflow-state.ts'
export type EvidenceKind = 'user'|'manufacturer'|'library'|'derived'|'assumption'
export type Datum<T> = { fact: Fact<T>, evidenceIds: string[] }
export type Issue = {
  code: string, path: string, level: 'block'|'warn',
  remedy: 'user'|'research'|'proposal'|'operator',
  message: string, evidenceIds: string[]
}
export type Gate<T> =
  | {ok:true, value:T, warnings:Issue[]}
  | {ok:false, issues:Issue[]}
export type EvidenceIndex=ReadonlyMap<string,EvidenceKind>
export function reject(code:string,path:string,remedy:Issue['remedy'],message:string,evidenceIds:string[]=[]):Gate<never>{
  return {ok:false,issues:[{level:'block',code,path,remedy,message,evidenceIds}]}
}
export function exact(raw:unknown,keys:string):raw is Record<string,unknown>{
  return !!raw && typeof raw==='object' && !Array.isArray(raw)
    && Object.keys(raw).length===keys.split(',').length && keys.split(',').every(k=>Object.hasOwn(raw,k))
}
export function parseDatum<T>(raw:unknown,valid:(v:unknown)=>v is T,index:EvidenceIndex,path:string):Gate<Datum<T>>{
  const bad=()=>reject('INPUT_INVALID',path,'user','值或来源不匹配')
  if(!exact(raw,'fact,evidenceIds')||!exact(raw.fact,'source,value')||!Array.isArray(raw.evidenceIds))return bad()
  const {source,value}=raw.fact
  const ids=[...raw.evidenceIds]
  if(source==='unknown')return value===null&&!ids.length
    ?{ok:true,value:{fact:{source,value:null},evidenceIds:[]},warnings:[]}:bad()
  if(source!=='user'&&source!=='rule'&&source!=='assumption')return bad()
  const kinds:EvidenceKind[]=source==='rule'?['manufacturer','library','derived']:[source]
  if(!ids.length||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id.trim()||
    !kinds.some(k=>index.get(id)===k)))return bad()
  if(value==null||typeof value==='number'&&!Number.isFinite(value)||!valid(value))return bad()
  return {ok:true,value:{fact:{source,value},evidenceIds:ids},warnings:[]}
}
export function requireKnown<T>(d:Datum<T>,path:string,owner:'user'|'research'):Gate<T>{
  if(d.fact.source==='unknown'||d.fact.source==='assumption')
    return reject(owner==='user'?'NEED_INPUT':'SOURCE_UNVERIFIED',path,owner,'缺少已确认依据',d.evidenceIds)
  return {ok:true,value:d.fact.value,warnings:[]}
}
export function orderIssues(list:Issue[]):Issue[]{
  const unique=new Map<string,Issue>()
  for(const i of list){
    const evidenceIds=[...i.evidenceIds].sort()
    unique.set(JSON.stringify([i.code,i.path,evidenceIds,i.level,i.remedy,i.message]),{...i,evidenceIds})
  }
  return [...unique.keys()].sort().map(k=>unique.get(k)!)
}
