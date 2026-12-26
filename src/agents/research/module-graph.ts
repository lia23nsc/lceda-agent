import type {LlmProvider} from '../../agent/types.ts'
import {askJson,type JsonIssue} from '../open-design.ts'
import {ModelFailure} from '../model-session.ts'
import {isDeepStrictEqual} from 'node:util'
import {bindIntent,type IntentV1,type TaskV1} from './architecture.ts'
import {reject,type Gate} from './fact.ts'
import {digestPlan} from './run.ts'

type Module={id:string,nodeIds:string[],requires:string[],policyIds:string[]}
export type ArchitectureV1=Pick<IntentV1,'version'|'links'|'ports'>&{
  intentSha256:string,modules:Module[],order:string[],
  coverage:{path:string,moduleIds:string[],evidenceIds:string[]}[]
}
const mismatch=(path:string)=>reject('SOURCE_UNVERIFIED',path,'proposal','核对冻结需求、端点角色与模块覆盖')
const byId=(a:{id:string},b:{id:string})=>a.id<b.id?-1:a.id>b.id?1:0

export function moduleOrder(modules:Module[]):Gate<string[]>{
  const pending=new Map(modules.map(m=>[m.id,m.requires]))
  if(pending.size!==modules.length||modules.some(m=>m.requires.some(k=>!pending.has(k))))return mismatch('/modules')
  const order:string[]=[]
  while(pending.size){
    const ready=[...pending.keys()].filter(k=>pending.get(k)!.every(d=>!pending.has(d))).sort()
    if(!ready.length){
      const path:string[]=[]
      let id=pending.keys().next().value!
      while(!path.includes(id)){
        path.push(id)
        id=pending.get(id)!.find(d=>pending.has(d))!
      }
      return reject('INPUT_INVALID','/requires','proposal',path.slice(path.indexOf(id)).concat(id).join(' -> '))
    }
    for(const k of ready){pending.delete(k);order.push(k)}
  }
  return {ok:true,value:order,warnings:[]}
}

// Rebind against the host task before deriving coverage. Bidirectional links add no design dependencies.
export function planModules(intent:IntentV1,task:TaskV1,proposed?:unknown):Gate<ArchitectureV1>{
  const bound=bindIntent(task,{
    nodes:intent.nodes.map(({id,kind,functionText})=>({id,kind,functionText})),
    links:intent.links.map(({id,kind,endpoints})=>({id,kind,endpoints})),
    ports:intent.ports.map(({id,node})=>({id,node})),
    claimRefs:task.claims.map(c=>({path:c.path,ids:[c.id]})),unresolved:[]
  })
  if(!bound.ok)return bound
  if(!isDeepStrictEqual(bound.value,intent))return mismatch('/intent')
  const nodes=[...intent.nodes].sort(byId),links=[...intent.links].sort(byId)
  const supplies=nodes.filter(n=>n.kind==='supply')
  if(supplies.length!==1||nodes.filter(n=>n.kind==='controller').length!==1)return mismatch('/nodes')
  const supply=supplies[0]!.id
  const roles=new Map(nodes.map(n=>[n.id,n.kind]))
  const powered=new Set<string>(),connected=new Set<string>()
  const owners=new Map<string,string[]>()
  for(const n of nodes)owners.set('/nodes/'+n.id,[n.id])
  for(const p of intent.ports)owners.set('/ports/'+p.id,[p.node])
  for(const link of links){
    const path='/links/'+link.id,ends=link.endpoints,ids=ends.map(e=>e.node)
    if(new Set(ids).size!==ids.length)return mismatch(path)
    owners.set(path,ids)
    const is=(role:string,kind:string)=>ends.filter(e=>e.role===role&&roles.get(e.node)===kind).length
    switch(link.kind){
      case 'power':
        if(is('out','supply')!==1||ends.some(e=>e.node!==supply&&(e.role!=='in'||powered.has(e.node))))return mismatch(path)
        ids.filter(k=>k!==supply).forEach(k=>powered.add(k))
        continue
      case 'I2C':
        if(is('controller','controller')!==1||is('target','peripheral')!==ends.length-1)return mismatch(path)
        break
      case 'SWD':
        if(ends.length!==2||is('probe','debug')!==1||is('target','controller')!==1)return mismatch(path)
        break
      case 'RESET':
        if(ends.length!==2||is('out','reset')!==1||is('in','controller')!==1)return mismatch(path)
        break
      case 'ALERT':
        if(ends.length!==2||is('out','peripheral')!==1||is('in','controller')!==1)return mismatch(path)
        break
      default:return reject('UNSUPPORTED',path,'research','缺少已核实的接口规则')
    }
    ids.forEach(k=>connected.add(k))
  }
  for(const n of nodes)if(n.id!==supply&&(!powered.has(n.id)||!connected.has(n.id)))return mismatch('/nodes/'+n.id)
  const modules=nodes.map(n=>({id:n.id,nodeIds:[n.id],requires:n.id===supply?[]:[supply],
    policyIds:links.filter(l=>l.endpoints.some(e=>e.node===n.id)).map(l=>l.kind+'/v1').filter((v,i,a)=>a.indexOf(v)===i).sort()}))
  const sorted=moduleOrder(modules)
  if(!sorted.ok)return sorted
  const coverage:ArchitectureV1['coverage']=[]
  for(const c of task.claims){
    const [,group,key]=c.path.split('/')
    const moduleIds=group==='rail'||group==='nominalMv'?[supply]:group==='locks'&&key&&roles.has(key)?[key]:
      owners.get('/'+group+'/'+key)
    if(!moduleIds)return mismatch(c.path)
    coverage.push({path:c.path,moduleIds:[...moduleIds],evidenceIds:[c.id]})
  }
  const value:ArchitectureV1={version:1,intentSha256:digestPlan({task,intent:{...intent,nodes,links},modules}),
    modules,links,ports:intent.ports,coverage,order:sorted.value}
  if(proposed!==undefined&&!isDeepStrictEqual(value,proposed))return mismatch('/architecture')
  return {ok:true,value,warnings:[]}
}

const prompt='仅按事实路径还原模块意图。返回 {nodes:[{id,kind,functionText}],links:[{id,kind,endpoints:[{node,role}]}],ports:[{id,node}],claimRefs:[{path,ids:[事实ID]}],unresolved:[{path,quote,code}]}。每项事实引用一次。'+
  '节点 supply/controller/peripheral/debug/reset/connector，接口 power/I2C/SWD/RESET/ALERT。不得给料号、脚号或批准状态。未覆盖原文用 NEED_INPUT 或 UNSUPPORTED。'

export async function planArchitecture(task:TaskV1,provider:LlmProvider,onIssue?:(i:JsonIssue)=>void):Promise<Gate<ArchitectureV1>>{
  const claims=task.claims.map(({id,path,value})=>({id,path,value}))
  for(const key of ['minMv','maxMv','limitMa']){
    const path='/rail/'+key,c=claims.find(x=>x.path===path)
    if(!c||typeof c.value!=='number'||c.value<=0)return reject(c?'INPUT_INVALID':'NEED_INPUT',path,'user','请确认供电范围和最大电流')
  }
  if(!claims.some(c=>c.path.startsWith('/nodes/'))||!claims.some(c=>c.path.startsWith('/links/')))
    return reject('NEED_INPUT','/claims','user','请确认功能与接口')
  try{
    return await askJson(provider,prompt,{goal:task.goal,claims},draft=>{
      const bound=bindIntent(task,draft)
      const result=bound.ok?planModules(bound.value,task):bound
      if(!result.ok){
        const first=result.issues[0]!
        if((first.code==='NEED_INPUT'||first.code==='UNSUPPORTED')&&!claims.some(c=>c.path.startsWith(first.path+'/')||c.path===first.path))return result
        throw Error(first.code+' '+first.path)
      }
      return result
    },onIssue)
  }catch(e){
    return reject(e instanceof ModelFailure?e.message:'PLAN_INVALID','/architecture','proposal',
      '架构提案未通过校验'+(e instanceof Error&&e.message?`：${e.message.slice(0,180)}`:''))
  }
}
