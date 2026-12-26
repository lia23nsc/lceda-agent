import {designBrief} from '../design-brief.ts'
import {isDeepStrictEqual} from 'node:util'
import {exact,orderIssues,reject,type Datum,type Gate,type Issue} from './fact.ts'
import {verifySpan,type RequestV1,type UserEvidence} from './request.ts'

export type TaskV1=Pick<RequestV1,'version'|'taskId'|'revision'|'goal'|'locks'>&{claims:UserEvidence[],sourceSetId:string}
const roles=['supply','controller','peripheral','debug','reset','transceiver','connector','bypass','bias'] as const
const buses=['power','I2C','SWD','UART','RESET','ALERT','CAN_BUS','DIFF'] as const
type Node={id:string,kind:typeof roles[number],functionText:string,evidenceIds:string[]}
type Link={id:string,kind:typeof buses[number],endpoints:{node:string,role:string}[],rateHz:Datum<number>|null,capPf:Datum<number>|null,evidenceIds:string[]}
type Port={id:string,node:string,pinRoles:Datum<string[]>}
export type IntentV1=Omit<TaskV1,'claims'|'sourceSetId'>&{
  rail:Record<'minMv'|'maxMv'|'limitMa',Datum<number>>,nodes:Node[],links:Link[],ports:Port[],
  unresolved:{path:string,quote:string,code:string}[]
}
const text=(v:unknown):v is string=>typeof v==='string'&&!!v&&v.trim()===v
const id=(v:unknown):v is string=>text(v)&&!v.includes('/')
const invalid=(path:string,ids:string[]=[])=>reject('INPUT_INVALID',path,'user','核对需求原文、确认版本与引用',ids)
function spanValue(path:string,quote:string,value:unknown){
  if(typeof value==='string')return quote===value&&!/^(?:不|禁止|无需)/.test(quote)
  const units:Record<string,number>={V:1000,mV:1,A:1000,mA:1,kHz:1000,Hz:1,pF:1}
  const match=/^(\d+(?:\.\d+)?)\s*(mV|V|mA|A|kHz|Hz|pF)$/.exec(quote)
  if(!match||Number(match[1])*units[match[2]]!==value)return false
  return path==='/nominalMv'?match[2].endsWith('V'):
    path.endsWith('/rateHz')?match[2].endsWith('Hz'):path.endsWith('/capPf')&&match[2]==='pF'
}

export function parseTask(raw:unknown,goal:string,confirmed:ReadonlyMap<string,UserEvidence>):Gate<TaskV1>{
  if(!exact(raw,'version,taskId,revision,goal,claims,locks,sourceSetId')||raw.version!==1||!text(raw.taskId)||
    !text(raw.sourceSetId)||!Number.isSafeInteger(raw.revision)||Number(raw.revision)<1||typeof goal!=='string'||goal.length>3000||!goal.trim()||raw.goal!==goal||
    !Array.isArray(raw.claims)||!Array.isArray(raw.locks))return invalid('/')
  const paths=new Map<string,string>(),ids=new Set<string>()
  for(const c of raw.claims){
    if(!exact(c,'id,taskId,revision,path,value,origin')||!text(c.id)||ids.has(c.id)||c.taskId!==raw.taskId||
      c.revision!==raw.revision||!text(c.path)||!c.path.startsWith('/')||!c.path.slice(1).split('/').every(id)||
      !(text(c.value)||Number.isFinite(c.value)||typeof c.value==='boolean'))return invalid('/claims')
    const prior=paths.get(c.path)
    if(prior)return invalid(c.path,[prior,c.id])
    const o=c.origin
    if(exact(o,'kind,start,end,quote')&&o.kind==='span'&&text(o.quote)&&typeof o.start==='number'&&typeof o.end==='number'){
      if(!verifySpan(goal,o.start,o.end,o.quote)||!spanValue(c.path,o.quote,c.value)||
        /(?:不使用|不用|禁止使用|禁用|排除|不需要|禁止|无需|不要|不允许)\s*$/.test(goal.slice(0,o.start)))return invalid(c.path)
    }else if(!exact(o,'kind')||o.kind!=='confirmation'||!isDeepStrictEqual(c,confirmed.get(c.id)))return invalid(c.path)
    paths.set(c.path,c.id);ids.add(c.id)
  }
  const locked=new Set<string>()
  for(const l of raw.locks){
    if(!exact(l,'path,value,evidenceId')||!text(l.path)||locked.has(l.path)||paths.get(l.path)!==l.evidenceId||
      !text(l.evidenceId)||raw.claims.find(c=>c.id===l.evidenceId)?.value!==l.value)return invalid('/locks', [...locked].map(p=>paths.get(p)!))
    locked.add(l.path)
  }
  return {ok:true,value:structuredClone(raw) as TaskV1,warnings:[]}
}

// The draft supplies topology only. The host resolves each leaf by its exact path.
export function bindIntent(task:TaskV1,draft:unknown):Gate<IntentV1>{
  if(!exact(draft,'nodes,links,ports,claimRefs,unresolved')||!Array.isArray(draft.claimRefs)||!Array.isArray(draft.unresolved)||!Array.isArray(draft.nodes)||!Array.isArray(draft.links)||!Array.isArray(draft.ports))return invalid('/draft')
  const claims=new Map(task.claims.map(c=>[c.path,c])),used=new Set<string>(),issues:Issue[]=[]
  function gap(path:string,code='NEED_INPUT',message='请确认缺少的条件'){
    issues.push({path,code,message,level:'block',remedy:'user',evidenceIds:[]})
  }
  const referenced=new Set<string>()
  for(const r of draft.claimRefs){
    if(!exact(r,'path,ids')||!text(r.path)||referenced.has(r.path)||!Array.isArray(r.ids)||
      r.ids.length!==1||!text(r.ids[0])||claims.get(r.path)?.id!==r.ids[0])return invalid('/claimRefs')
    referenced.add(r.path)
  }
  for(const g of draft.unresolved){
    if(!exact(g,'path,quote,code')||!text(g.path)||!text(g.quote)||!task.goal.includes(g.quote)||
      (g.code!=='NEED_INPUT'&&g.code!=='UNSUPPORTED'))return invalid('/unresolved')
    gap(g.path,g.code,g.quote)
  }
  for(const lock of task.locks)if(lock.path.startsWith('/locks/'))used.add(lock.path)
  function numberAt(path:string):Datum<number>{
    const c=claims.get(path)
    if(c&&typeof c.value==='number'&&c.value>0){
      used.add(path)
      return {fact:{source:'user',value:c.value},evidenceIds:[c.id]}
    }
    gap(path,c?'INPUT_INVALID':'NEED_INPUT')
    return {fact:{source:'unknown',value:null},evidenceIds:[]}
  }
  const rail={minMv:numberAt('/rail/minMv'),maxMv:numberAt('/rail/maxMv'),limitMa:numberAt('/rail/limitMa')}
  const min=rail.minMv.fact.value,max=rail.maxMv.fact.value,nominal=claims.get('/nominalMv')?.value
  if(min!==null&&max!==null&&min>max)return invalid('/rail')
  if(nominal!==undefined){
    if(typeof nominal!=='number'||nominal<=0||min!==null&&nominal<min||max!==null&&nominal>max)return invalid('/nominalMv')
    used.add('/nominalMv')
  }
  const nodes:Node[]=[],links:Link[]=[],ports:Port[]=[],seen=new Set<string>()
  function take(path:string,value:string,refs:string[]){
    const c=claims.get(path)
    if(!c||c.value!==value)return false
    used.add(path);refs.push(c.id);return true
  }
  for(const n of draft.nodes){
    const refs:string[]=[]
    if(!exact(n,'id,kind,functionText')||!id(n.id)||seen.has(n.id)||!text(n.kind)||!text(n.functionText)||
      !roles.some(r=>r===n.kind)||!take('/nodes/'+n.id+'/kind',n.kind,refs)||
      !take('/nodes/'+n.id+'/functionText',n.functionText,refs))return invalid('/nodes')
    nodes.push({...n,evidenceIds:refs} as Node);seen.add(n.id)
  }
  for(const role of ['supply','controller'])if(!nodes.some(n=>n.kind===role))gap('/nodes/'+role)
  if(!draft.links.length)gap('/links')
  for(const l of draft.links){
    const refs:string[]=[],path='/links/'+String(l?.id)
    if(!exact(l,'id,kind,endpoints')||!id(l.id)||seen.has(l.id)||!text(l.kind)||!buses.some(k=>k===l.kind)||
      !Array.isArray(l.endpoints)||l.endpoints.length<2||!take(path+'/kind',l.kind,refs))return invalid('/links')
    const endpoints:Link['endpoints']=[]
    for(const [i,e] of l.endpoints.entries()){
      const p=path+'/endpoints/'+i
      if(!exact(e,'node,role')||!nodes.some(n=>n.id===e.node)||!id(e.node)||!text(e.role)||
        !take(p+'/node',e.node,refs)||!take(p+'/role',e.role,refs))return invalid(p)
      endpoints.push({node:e.node,role:e.role})
    }
    const rateHz=['power','RESET'].includes(l.kind)?null:numberAt(path+'/rateHz')
    const capPf=l.kind==='I2C'?numberAt(path+'/capPf'):null
    links.push({id:l.id,kind:l.kind as Link['kind'],endpoints,rateHz,capPf,evidenceIds:refs});seen.add(l.id)
  }
  for(const p of draft.ports){
    const refs:string[]=[]
    if(!exact(p,'id,node')||!id(p.id)||seen.has(p.id)||!id(p.node)||!nodes.some(n=>n.id===p.node)||
      !take('/ports/'+p.id+'/node',p.node,refs))return invalid('/ports')
    const pinRoles:string[]=[],prefix='/ports/'+p.id+'/pinRoles/'
    while(claims.has(prefix+pinRoles.length)){
      const path=prefix+pinRoles.length,v=claims.get(path)!.value
      if(!text(v)||!take(path,v,refs))return invalid(path)
      pinRoles.push(v)
    }
    if(!pinRoles.length)gap(prefix)
    ports.push({id:p.id,node:p.node,pinRoles:{fact:{source:'user',value:pinRoles},evidenceIds:refs}});seen.add(p.id)
  }
  for(const n of nodes)if(n.kind==='connector'&&!ports.some(p=>p.node===n.id))gap('/ports/'+n.id)
  const brief=designBrief(task.goal)
  for(const c of brief.interfaces)if(!links.some(l=>l.kind===c.value))
    gap('/goal/'+c.start,'UNSUPPORTED',c.quote)
  for(const c of brief.locks)if(!task.locks.some(l=>l.value===c.value))gap('/goal/'+c.start,'NEED_INPUT',c.quote)
  for(const c of brief.excluded)gap('/goal/'+c.start,'UNSUPPORTED',c.quote)
  for(const message of brief.conflicts)gap('/goal','NEED_INPUT',message)
  for(const clause of task.goal.split(/[，,。；;\n]/).filter(Boolean)){
    if(/第二个|第二路|两个外设|两路外设/.test(clause)&&nodes.filter(n=>n.kind==='peripheral').length<2)
      gap('/nodes/peripheral','NEED_INPUT',clause)
    if(/调试/.test(clause)&&!nodes.some(n=>n.kind==='debug'))gap('/nodes/debug','NEED_INPUT',clause)
    if(/复位/.test(clause)&&!nodes.some(n=>n.kind==='reset'))gap('/nodes/reset','NEED_INPUT',clause)
    if(/禁止|不要|无需|不使用|禁用/.test(clause))gap('/goal','UNSUPPORTED',clause)
  }
  for(const c of task.claims)if(!used.has(c.path))gap(c.path,'UNSUPPORTED',c.origin.kind==='span'?c.origin.quote:String(c.value))
  for(const path of used)if(!referenced.has(path))gap(path,'INPUT_INVALID','草案缺少来源引用')
  if(issues.length)return {ok:false,issues:orderIssues(issues)}
  const {version,taskId,revision,goal,locks}=task
  return {ok:true,value:{version,taskId,revision,goal,locks,rail,nodes,links,ports,unresolved:[]},warnings:[]}
}
