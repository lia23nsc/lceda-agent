import assert from 'node:assert/strict'
import test from 'node:test'
import {stackRouteFixture} from './research-pcb-stack-route-fixture.ts'
import {classifyRetention,type RetentionSnapshot} from '../src/agents/research/pcb-stack-retention.ts'

test('原线孔与铺铜完整时必须能区分保留和缺铜，不能再次创建图元',async()=>{
  const f=await stackRouteFixture(),r=await f.run();assert(r.ok)
  const {raw:data,ids,reading,plan,placed}=r.value
  const original:RetentionSnapshot={data,ids,reading,plan,placed,target:f.target.stack!.target,binding:f.target.binding,options:f.options}
  f.events.length=0
  const live=structuredClone(original)
  live.reading.sessionId='inspecting'
  const check=()=>classifyRetention(original,live)
  assert.deepEqual(check(),{ok:true,value:'RETAINED',warnings:[]})
  live.data.observation.poured.pop()
  assert(!check().ok)
  const {heat}=live.data.observation
  live.data.observation={heat,pours:[],regions:[],poured:[]}
  assert(!check().ok)
  delete live.ids.pourIds
  delete live.ids.regionIds
  assert.deepEqual(check(),{ok:true,value:'POUR_ONLY',warnings:[]})
  live.data.copper.lines.pop()
  assert(!check().ok)
  assert.deepEqual(f.writes(),[])
})
