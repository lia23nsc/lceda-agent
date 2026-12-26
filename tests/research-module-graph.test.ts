import {modelSession} from '../src/agents/model-session.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {parseTask,bindIntent} from '../src/agents/research/architecture.ts'
import {planModules,moduleOrder,planArchitecture} from '../src/agents/research/module-graph.ts'
import type {UserEvidence} from '../src/agents/research/request.ts'

function fixture(){
  const identity={taskId:'t',revision:1},claims:UserEvidence[]=[]
  function add(path:string,value:string|number){
    claims.push({...identity,path,value,id:path,origin:{kind:'confirmation'}})
  }
  add('/rail/minMv',3200);add('/rail/maxMv',3400);add('/rail/limitMa',250)
  const nodes=Object.entries({s:'supply',m:'controller',a:'peripheral',b:'peripheral',d:'debug'}).map(([id,kind])=>{
    add('/nodes/'+id+'/kind',kind);add('/nodes/'+id+'/functionText',id)
    return {id,kind,functionText:id}
  })
  function link(id:string,kind:string,roles:Record<string,string>){
    const root='/links/'+id
    add(root+'/kind',kind)
    if(kind!=='power')add(root+'/rateHz',100000)
    if(kind==='I2C')add(root+'/capPf',100)
    const endpoints=Object.entries(roles).map(([node,role],i)=>{
      add(root+'/endpoints/'+i+'/node',node);add(root+'/endpoints/'+i+'/role',role)
      return {node,role}
    })
    return {id,kind,endpoints}
  }
  const links=[link('v','power',{s:'out',m:'in',a:'in',b:'in',d:'in'}),
    link('bus','I2C',{m:'controller',a:'target',b:'target'}),link('dbg','SWD',{m:'target',d:'probe'})]
  const goal='双外设共享 I2C，保留调试'
  const t=parseTask({...identity,goal,claims,version:1,sourceSetId:'set',locks:[]},goal,new Map(claims.map(c=>[c.id,c])))
  assert(t.ok)
  const r=bindIntent(t.value,{nodes,links,ports:[],claimRefs:claims.map(c=>({path:c.path,ids:[c.id]})),unresolved:[]})
  assert(r.ok)
  return {intent:r.value,task:t.value,draft:{nodes,links,ports:[],claimRefs:claims.map(c=>({path:c.path,ids:[c.id]})),unresolved:[]}}
}
test('共享总线可重放，覆盖每项需求，模块顺序稳定',()=>{
  const {intent,task}=fixture(),a=planModules(intent,task)
  assert(a.ok)
  assert.equal(a.value.order[0],'s')
  assert.equal(a.value.coverage.length,task.claims.length)
  intent.nodes.reverse()
  assert.deepEqual(planModules(intent,task),a)
  for(const c of task.claims)assert(!planModules(intent,{...task,claims:task.claims.filter(x=>x!==c)}).ok)
  assert(!planModules(intent,task,{...a.value,coverage:[]}).ok)
})
test('漏外设、重复、悬空、双输出和错误域均拒绝',()=>{
  for(const edit of [(i:ReturnType<typeof fixture>['intent'])=>i.nodes.splice(3,1),
    (i:ReturnType<typeof fixture>['intent'])=>i.nodes.push(i.nodes[0]!),
    (i:ReturnType<typeof fixture>['intent'])=>i.links[1]!.endpoints[0]!.node='missing',
    (i:ReturnType<typeof fixture>['intent'])=>i.links[0]!.endpoints[1]!.role='out',
    (i:ReturnType<typeof fixture>['intent'])=>Object.assign(i.links[0]!,{domain:'5V'})]){
    const {intent,task}=fixture()
    edit(intent)
    assert(!planModules(intent,task).ok)
  }
})

test('依赖环返回闭合路径',()=>{
  const r=moduleOrder(['a','b'].map(id=>({id,nodeIds:[id],policyIds:[],requires:[id==='a'?'b':'a']})))
  assert(!r.ok&&r.issues[0]?.message==='a -> b -> a')
})

test('两种工具模式同图，拒答立即停，越权或遗漏至多纠正一次',async()=>{
  const {task,draft,intent}=fixture()
  for(const mode of ['native','text'])for(const scenario of ['clean','fix','omit','refuse']){
    let count=0
    const session=modelSession({WISH_PROVIDER:'compatible',WISH_MODEL:'offline',WISH_OPENAI_KEY:'test',
      WISH_TOOL_MODE:mode,WISH_OPENAI_BASE_URL:'https://example.invalid/v1'},{calls:4,http:4,tokens:12000},async()=>{
      count++
      const reply=scenario==='omit'?{...draft,links:[]}:scenario==='fix'&&count===1?{...draft,approved:true,mpn:'X'}:draft
      return Response.json({usage:{prompt_tokens:5,completion_tokens:6},choices:[{finish_reason:'stop',
        message:scenario==='refuse'?{refusal:'no'}:{content:JSON.stringify(reply)}}]})
    })
    const result=await planArchitecture(task,session.provider)
    if(scenario==='clean'||scenario==='fix')assert.deepEqual(result,planModules(intent,task))
    else assert(!result.ok)
    assert.equal(count,scenario==='fix'||scenario==='omit'?2:1)
    assert.equal(session.report().http,count)
  }
})
