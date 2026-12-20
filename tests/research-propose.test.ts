import test from 'node:test'
import assert from 'node:assert/strict'
import {extractRequest,meter,type Budget} from '../src/agents/research/propose.ts'
const budget=():Budget=>({mode:'native',extract:0,plan:0,http:0,events:[]})
test('missing isolation requirement stops before planning',async()=>{
 const b=budget()
 const r=await extractRequest('隔离',{id:'test',complete:async()=>({content:'{"fields":[]}',finishReason:'stop',toolCalls:[]})},b)
 assert(!r.ok)
 assert.equal(b.plan,0)
})
test('format correction and retries share the transport cap',async()=>{
 for(const mode of ['native','text'] as const){
   const b={...budget(),mode,http:mode==='native'?6:12}
   let calls=0
   await assert.rejects(meter(b,async()=>{calls++;return new Response()})('https://example.invalid'))
   assert.equal(calls,0)
 }
})
