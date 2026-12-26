import assert from 'node:assert/strict'
import test from 'node:test'
import {digestPlan} from '../src/agents/research/run.ts'
import {repairModules,repairPrompt,type RepairState} from '../src/agents/research/module-repair.ts'
const state:RepairState={revision:1,taskSha256:digestPlan('task'),remaining:1,
  values:{sensor:{candidate:'K1'},other:{candidate:'K5'}},
  dependencies:{sensor:['bus','power'],bus:['nets'],power:['nets'],nets:['sheets','pcb'],sheets:[],pcb:[],other:[]},
  hashes:Object.fromEntries(['sensor','other','bus','power','nets','sheets','pcb'].map(k=>[k,digestPlan(k)])),
  issues:[{id:'I1',nodeId:'sensor',code:'ELECTRICAL',remedy:'proposal',field:'candidate',options:['K2']}]}
const patch={version:1,baseSha256:digestPlan(state),revision:1,issueIds:['I1'],edits:[{nodeId:'sensor',field:'candidate',value:'K2'}]}
test('依赖闭包复算后全局核验，原方案只读且不能重复',()=>{
  const r=repairModules(state,patch,(values,affected)=>{
    assert.deepEqual(affected,['bus','nets','pcb','power','sensor','sheets'])
    assert.equal(values.sensor?.candidate,'K2')
    return {ok:true,value:{...state.hashes,sensor:digestPlan('new')},warnings:[]}
  })
  assert(r.ok&&r.value.remaining===0&&r.value.revision===2)
  assert.equal(state.values.sensor?.candidate,'K1')
  assert(!repairModules(r.value,patch,()=>assert.fail()).ok)
})
test('过期、未知、跨模块、重复、越权与超预算均不复算',()=>{
  for(const change of [{revision:2},{baseSha256:digestPlan('other')},{approved:true},{edits:Array(5).fill(patch.edits[0])},
    ...[{nodeId:'other'},{field:'rating'},{value:'TST62871'},{value:'K1'}].map(c=>({edits:[{...patch.edits[0],...c}]}))])
    assert(!repairModules(state,{...patch,...change},()=>assert.fail()).ok)
  const exhausted={...state,remaining:0}
  assert(!repairModules(exhausted,{...patch,baseSha256:digestPlan(exhausted)},()=>assert.fail()).ok)
  assert(!repairPrompt({...state,issues:[{...state.issues[0]!,options:['TST62871']}]}).ok)
  for(const hashes of [state.hashes,{...state.hashes,other:digestPlan('wrong')}])
    assert(!repairModules(state,patch,()=>({ok:true,value:hashes,warnings:[]})).ok)
})
