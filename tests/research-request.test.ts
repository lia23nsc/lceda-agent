import test from 'node:test'
import assert from 'node:assert/strict'
import {parseRequest,diffRequest,verifySpan,type UserEvidence} from '../src/agents/research/request.ts'
const unknown={fact:{source:'unknown',value:null},evidenceIds:[]}
function sample(kind='can'){
  const fields=kind==='can'?'controller isolated fd position termination impedanceOhm allowedDeviationPct onboardTerminationPresentElsewhere startup protection':'capPf riseNs sinkMa lowMv external addresses'
  return {version:1,taskId:'t',revision:1,goal:'控制器逻辑 3.3 V，板上供电 5 V',kind,
    target:unknown,manufacturer:unknown,package:unknown,logicMv:unknown,bitRate:unknown,
    boardMv:{fact:{source:'user',value:5000},evidenceIds:['b']},ports:[],
    locks:[{path:'/boardMv',value:5000,evidenceId:'b'}],
    options:{kind,...Object.fromEntries(fields.split(' ').map(k=>[k,unknown]))}}
}
const evidence:UserEvidence={taskId:'t',revision:1,id:'b',path:'/boardMv',value:5000,origin:{kind:'confirmation'}}
const read=(raw:unknown,e=evidence)=>parseRequest(raw,new Map([['b','user']]),[e])
test('voltage evidence binds exact field and version',()=>{
  const r=sample()
  r.boardMv.fact.value=3300
  const result=read(r)
  assert(!result.ok)
  assert.equal(result.issues[0].path,'/boardMv')
  assert(!read(sample(),{...evidence,revision:2}).ok)
  assert(!read(sample(),{...evidence,path:'/logicMv'}).ok)
})
test('strict drafts and spans',()=>{
  for(const r of [sample(),sample('i2c')]){
    const before=structuredClone(r)
    assert(read(r).ok)
    assert.deepEqual(before,r)
    assert(!read({...r,extra:true}).ok)
    assert(!read({...r,locks:r.locks.concat(r.locks)}).ok)
  }
  assert(verifySpan('非隔离',0,3,'非隔离'))
  assert(!verifySpan('非隔离',0,3,'隔离'))
})
test('semantic change invalidates approval',()=>{
  const result=read(sample())
  assert(result.ok)
  const v=result.value
  assert.equal(diffRequest(v,{...v,goal:'隔离'}).invalidateFrom,'INPUT')
  assert.equal(diffRequest(v,structuredClone(v)).invalidateFrom,null)
  assert.equal(diffRequest(v,{...v,target:v.manufacturer,package:{fact:{value:'B',source:'user'},evidenceIds:['p']}}).invalidateFrom,'RESEARCH')
})
