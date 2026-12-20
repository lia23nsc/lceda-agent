import test from 'node:test'
import assert from 'node:assert/strict'
import {fetchOfficial,cacheDocument} from '../src/agents/research/fetch.ts'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const url='https://demo.invalid/a'
const policy={online:true,hosts:['demo.invalid'],pdf:true}
const data=Buffer.from('%PDF-1.4\n%%EOF')
const response={address:'93.184.216.34',status:200,type:'application/pdf',body:[data]}
test('redirect denied before second call',async()=>{
  let calls=0
  await assert.rejects(fetchOfficial(url,policy,async()=>{calls++;return {...response,status:302,location:'https://evil.invalid/'}}))
  assert.equal(calls,1)
  await assert.rejects(fetchOfficial(url,{...policy,online:false},async()=>{calls++;return response}))
  assert.equal(calls,1)
})
test('reject wrong address, oversized payload, loop and truncation',async()=>{
  for(const r of [{address:'127.0.0.1'},{body:[Buffer.alloc(26*1024*1024)]},{status:302,location:url},{length:999},{type:'text/html'}])
    await assert.rejects(fetchOfficial(url,policy,async()=>({...response,...r})))
  assert.deepEqual((await fetchOfficial(url,policy,async()=>response)).bytes,data)
})
test('immutable cache detects corruption',()=>{
  const root=mkdtempSync(join(tmpdir(),'research-'))
  const m={revision:'a',identity:{manufacturer:'Demo',mpn:'X',package:'Y'}}
  const a=cacheDocument(data,m,root)
  assert.deepEqual(cacheDocument(data,m,root),a)
  writeFileSync(a.path,'bad')
  assert.throws(()=>cacheDocument(data,m,root))
})
