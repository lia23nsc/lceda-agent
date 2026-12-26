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
