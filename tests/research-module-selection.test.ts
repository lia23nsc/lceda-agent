import test from 'node:test'
import assert from 'node:assert/strict'
import {buildCandidateSet} from '../src/agents/research/module-selection.ts'
const profile={manufacturer:'Demo',hosts:['demo.invalid'],url:'https://demo.invalid/index',format:'rows' as const}
const catalog=['F100-R','F101-R'].map(mpn=>({manufacturer:'Demo',mpn,family:mpn.slice(0,4),package:'QFN-8'}))
const set={id:'demo',profiles:[profile],catalog,documentIds:['doc'],policyIds:['i2c'],expiresAtMs:500}
const req={architectureSha256:'a'.repeat(64),sourceSetId:'demo',interface:'I2C',minMv:3200,maxMv:3400,package:'QFN-8',lock:null}
const index={sets:new Map([[set.id,set]]),now:100,readIndex:async()=>catalog.map(q=>q.mpn+'|QFN-8|'+q.mpn+'.pdf').join('\n'),
  supports:()=>true}
test('目录换序不改摘要，官方多行报价只算一个订货号',async()=>{
  const a=await buildCandidateSet('sensor',req,index)
  assert(a.ok)
  assert.equal(a.value.queries.length,2)
  const reverse={...set,catalog:[...catalog].reverse()}
  assert.deepEqual(await buildCandidateSet('sensor',req,{...index,sets:new Map([[set.id,reverse]])}),a)
})
test('无可信域、过期、漏后缀、伪造来源和换锁在读取前停止',async()=>{
  let calls=0
  const readIndex=async()=>{calls++;return ''}
  for(const patch of [{expiresAtMs:100},{profiles:[{...profile,url:'https://other.invalid'}]},
    {catalog:[catalog[0],catalog[0]]},{catalog:catalog.map(q=>({...q,mpn:q.family}))},
    {catalog:catalog.map(q=>({...q,url:'https://demo.invalid'}))}]){
    const r=await buildCandidateSet('sensor',req,{...index,readIndex,sets:new Map([[set.id,{...set,...patch}]])})
    assert(!r.ok)
  }
  assert(!(await buildCandidateSet('sensor',{...req,lock:'F100-R'},{...index,readIndex},async()=>catalog)).ok)
  assert.equal(calls,0)
  const r=await buildCandidateSet('sensor',{...req,lock:'F100-R'},index)
  assert(r.ok&&r.value.locked&&r.value.queries.length===1)
})
test('无授权来源不调用模型；目录不足仅提案一次，必须通过原厂订货行',async()=>{
  let calls=0
  const propose=async()=>{calls++;return catalog}
  assert(!(await buildCandidateSet('sensor',req,{...index,sets:new Map()},propose)).ok)
  assert.equal(calls,0)
  const empty={...index,sets:new Map([[set.id,{...set,catalog:[]}]])}
  const r=await buildCandidateSet('sensor',req,empty,propose)
  assert(r.ok&&r.value.origin==='model')
  assert.equal(calls,1)
  assert(!(await buildCandidateSet('sensor',req,{...empty,readIndex:async()=> 'AI citation'},propose)).ok)
})
