import assert from 'node:assert/strict'
import test from 'node:test'
import {parseTask,bindIntent} from '../src/agents/research/architecture.ts'
import type {UserEvidence} from '../src/agents/research/request.ts'

const goal='外供 3.3 V，增加第二个 I²C 外设，保留调试'
const identity={taskId:'t1',revision:1}
const nominal={...identity,id:'u1',path:'/nominalMv',value:3300,origin:{kind:'span',start:3,end:8,quote:'3.3 V'}} as const
const task={...identity,version:1,goal,claims:[nominal],locks:[],sourceSetId:'public'}
const draft={nodes:[],links:[],ports:[],claimRefs:[{path:nominal.path,ids:[nominal.id]}],unresolved:[]}
function confirmed(path:string,value:UserEvidence['value'],id=path):UserEvidence{
  return {...identity,path,value,id,origin:{kind:'confirmation'}}
}
function parse(claims:UserEvidence[]){
  return parseTask({...task,claims},goal,new Map(claims.map(c=>[c.id,c])))
}
test('标称电压不等于上下限，缺口禁止选型',()=>{
  const t=parseTask(task,goal,new Map())
  assert(t.ok)
  const r=bindIntent(t.value,draft)
  assert(!r.ok)
  for(const key of ['minMv','maxMv','limitMa'])assert(r.issues.some(i=>i.path==='/rail/'+key&&i.code==='NEED_INPUT'))
  assert(!bindIntent(t.value,{...draft,rail:{minMv:3300}}).ok)
})
test('拒绝错引、伪造确认、跨版、额外字段、单位错误和锁冲突',()=>{
  const lock=confirmed('/locks/controller','ABC123')
  for(const c of [{...nominal,revision:2},{...nominal,value:3.3},{...nominal,extra:true},lock,
    {...nominal,path:'/rail/maxMv'},{...nominal,origin:{...nominal.origin,end:9}}])
    assert(!parseTask({...task,claims:[c]},goal,new Map()).ok)
  const raw={...task,claims:[lock],locks:[{path:lock.path,evidenceId:lock.id,value:lock.value}]}
  const index=new Map([[lock.id,lock]])
  assert(parseTask(raw,goal,index).ok)
  assert(!parseTask({...raw,locks:[{...raw.locks[0],value:'XYZ'}]},goal,index).ok)
  assert(!parseTask(raw,goal,new Map([[lock.id,{...lock,revision:2}]])).ok)
  assert(!parse([lock,lock]).ok)
})
test('否定与零值不能丢弃，未知要求保留原文',()=>{
  const t=parse([confirmed('/externalPullup',false),confirmed('/temperature/minC',0)])
  assert(t.ok)
  const r=bindIntent(t.value,{...draft,claimRefs:[]})
  assert(!r.ok&&r.issues.some(i=>i.code==='UNSUPPORTED'&&i.path==='/externalPullup'))
})

test('宿主逐项绑定端口与接口，漏节点、猜脚序或伪造引用失败',()=>{
  const nodes=[{id:'s',kind:'supply',functionText:'外供'},{id:'m',kind:'controller',functionText:'控制'}]
  const endpoints=[{node:'s',role:'out'},{node:'m',role:'in'}]
  const links=[{id:'v',kind:'power',endpoints}]
  const ports=[{id:'p',node:'s'}]
  const claims=[confirmed('/rail/minMv',3200),confirmed('/rail/maxMv',3400),confirmed('/rail/limitMa',100),
    ...nodes.flatMap(n=>[confirmed('/nodes/'+n.id+'/kind',n.kind),confirmed('/nodes/'+n.id+'/functionText',n.functionText)]),
    confirmed('/links/v/kind','power'),...endpoints.flatMap((e,i)=>[
      confirmed('/links/v/endpoints/'+i+'/node',e.node),confirmed('/links/v/endpoints/'+i+'/role',e.role)]),
    confirmed('/ports/p/node','s'),confirmed('/ports/p/pinRoles/1','GND'),confirmed('/ports/p/pinRoles/0','VCC')]
  const t=parseTask({...task,goal:'外供控制板',claims},'外供控制板',new Map(claims.map(c=>[c.id,c])))
  assert(t.ok)
  const proposal={nodes,links,ports,claimRefs:claims.map(c=>({path:c.path,ids:[c.id]})),unresolved:[]}
  const r=bindIntent(t.value,proposal)
  assert(r.ok)
  assert.deepEqual(r.value.ports[0].pinRoles.fact.value,['VCC','GND'])
  for(const change of [{nodes:nodes.slice(1)},{claimRefs:[]},{ports:[{...ports[0],pinRoles:['GND']}]},
    {unresolved:[{path:'/goal',quote:'控制板',code:'UNSUPPORTED'}]}])
    assert(!bindIntent(t.value,{...proposal,...change}).ok)
})

test('禁止把否定料号变成锁或将原文要求静默删除',()=>{
  const phrase='禁止使用 ABC123'
  const c={...nominal,path:'/locks/controller',value:'ABC123',origin:{kind:'span',start:5,end:11,quote:'ABC123'}}
  assert(!parseTask({...task,goal:phrase,claims:[c]},phrase,new Map()).ok)
  const t=parseTask(task,goal,new Map())
  assert(t.ok)
  const r=bindIntent(t.value,draft)
  assert(!r.ok&&r.issues.some(i=>i.message.includes('第二个'))&&r.issues.some(i=>i.message.includes('调试')))
})
