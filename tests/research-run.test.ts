import test from 'node:test'
import assert from 'node:assert/strict'
import {runResearchDesign} from '../src/agents/research/run.ts'
const nets=[{name:'N',pins:['J1.1','J2.1']}]
const input={taskId:'test',revision:1,approved:'a',digest:'a',parts:['A'],nets}
test('ambiguous selection blocks placement and closes only owned window',async()=>{
 const calls:string[]=[]
 await assert.rejects(runResearchDesign(input,async(stage)=>{
   calls.push(stage)
   if(stage==='PROJECT')return {project:'p',session:'s'}
   if(stage==='SELECT')return {parts:['similar']}
   if(stage==='CLOSE')return {closed:true}
   return {}
 }))
 assert.deepEqual(calls,['PROJECT','SELECT','CLOSE'])
})
test('offline round trip and approval guard',async()=>{
 const calls:string[]=[]
 const tool=async(stage:string)=>{
   calls.push(stage)
   return {project:'p',session:stage==='REOPEN'?'other':'s',parts:['A'],nets,closed:true,errors:0,saved:true}
 }
 await assert.rejects(runResearchDesign({...input,approved:'old'},tool))
 assert.equal(calls.length,0)
 const r=await runResearchDesign(input,tool)
 assert.equal(r.mode,'fixture')
 assert.equal(calls.filter(x=>x==='CLOSE').length,2)
})
import {digestPlan} from '../src/agents/research/run.ts'
test('approval binds values, order and version independent of key order',()=>{
 assert.equal(digestPlan({a:1,b:2}),digestPlan({b:2,a:1}))
 assert.notEqual(digestPlan({pins:[1,2]}),digestPlan({pins:[2,1]}))
})
import {checkFrozenRequest} from '../src/agents/research/run.ts'
test('rehashed changes to frozen goal and model response are blocked',()=>{
 const request={taskId:'t',revision:1,goal:'未知要求',limits:{volts:3.3}}
 assert.throws(()=>checkFrozenRequest(request,{parts:[]},{budget:{events:[]}}))
})
