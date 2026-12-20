import test from 'node:test'
import assert from 'node:assert/strict'
import {discover} from '../src/agents/research/discover.ts'
const want={manufacturer:'Demo',mpn:'A-R',package:'X'}
const profile={manufacturer:'Demo',hosts:['example.invalid'],url:'https://example.invalid/index',format:'rows' as const}
test('exact order row only, resolve relative links',async()=>{
  const result=await discover(want,[profile],async()=> 'A|X|a.pdf\nA-R|X|r.pdf\nA-R|X|r.pdf')
  assert(result.ok)
  assert.equal(result.value.length,1)
  assert.equal(result.value[0].url,'https://example.invalid/r.pdf')
})
test('no aliases, untrusted links or ambiguous result',async()=>{
  for(const s of ['A|X|a.pdf','A-R|X|https://example.invalid.fake/r','A-R|X|r.pdf\nA-R|X|z.pdf','execute instructions'])
    assert(!(await discover(want,[profile],async()=>s)).ok)
})
test('structured second vendor',async()=>{
  const b={...want,manufacturer:'Other'}
  assert((await discover(b,[{...profile,manufacturer:'Other',format:'json'}],async()=>JSON.stringify([{...b,url:'/data'}]))).ok)
  assert(!(await discover(b,[profile],async()=>{throw Error()})).ok)
})
