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
test('validate field spans for CAN and retain missing parameters',async()=>{
 const goal='经典CAN，板上供电 5 V，控制器逻辑 3.3 V，非隔离，500 kbps，总线末端'
 const fields=goal.split('，').map(quote=>({quote,start:goal.indexOf(quote),end:goal.indexOf(quote)+quote.length}))
 const result=await extractRequest(goal,{id:'test',complete:async()=>({content:JSON.stringify({fields}),finishReason:'stop',toolCalls:[]})},budget())
 assert(result.ok)
 assert.equal(result.value.find(f=>f.path==='/bitRate')?.value,500000)
 assert.equal(result.value.find(f=>f.path==='/boardMv')?.value,5000)
})
import {researchProvider} from '../src/agents/research/propose.ts'
test('provider transport is counted on both modes',async()=>{
 for(const mode of ['native','text'] as const){
   const b={...budget(),mode}
   const provider=researchProvider(b,{WISH_PROVIDER:'compatible',WISH_OPENAI_BASE_URL:'https://example.invalid/v1',WISH_OPENAI_KEY:'test',WISH_MODEL:'test'},async()=>Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{}'}}]}))
   await provider.complete([{role:'user',content:'sample'}],[])
   assert.equal(b.http,1)
 }
})
import {sensorGoal} from '../src/agents/research/propose.ts'
test('reject extra requirements or changed pin sequence',()=>{
 const goal='设计 SHT40-AD1B-R3 温湿度模块，3.3 V 单电源，I2C 100 kHz，主机无上拉，四针顺序为供电、地、时钟、数据，总电容 100 pF，上升时间 1000 ns，灌电流 3 mA，低电平 0.4 V，去耦 100 nF'
 assert.throws(()=>sensorGoal(goal+'，加隔离'))
 assert.throws(()=>sensorGoal(goal.replace('时钟、数据','数据、时钟')))
 assert.equal(sensorGoal(goal).limits.volts,3.3)
})
