import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {researchParts,sourceSummary} from '../src/agents/research/plan.ts'
import type {SourceOptions} from '../src/agents/research/sources.ts'

const goal='TI 逻辑接口，3.3V 供电，SOT-23-5 封装'
const chip={ref:'U1',query:'logic gate',purpose:'逻辑'}
const header={ref:'J1',query:'HDR4',purpose:'接口'}
const plan={title:'逻辑板',modules:['逻辑'],questions:[],parts:[chip,header]}
const low={manufacturer:'TI',mpn:'X123DBVR',family:'X123',package:'SOT-23-5'}
const high={...low,mpn:'Y456DBVR',family:'Y456'}
const draft={candidates:[low,high]}
function run(answers:unknown[],text=goal,ref?:string){
  let asks=0,loads=0
  const provider={id:'fixture',complete:async()=>({content:JSON.stringify(answers[asks++]),toolCalls:[],finishReason:'stop' as const})}
  const transport:SourceOptions['transport']=async url=>{
    loads++
    if(url.href.includes('Y456'))throw Error('unavailable')
    const pdf=url.href.includes('/lit/')
    const text=pdf?'%PDF-1.7\nsecret-payload\n%%EOF':'<meta content="X123DBVR - test in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/X123">'
    return {address:'8.8.8.8',status:200,type:pdf?'application/pdf':'text/html',body:[Buffer.from(text)]}
  }
  return researchParts(text,provider,{ref,online:true,transport}).then(result=>({result,asks,loads}))
}

test('missing supply, conflicting constraints and incomplete plans do not reach document lookup',async()=>{
  for(const g of ['TI 逻辑接口','输入3V，输入5V','设计 LDO，输入 3V','3.3V 供电，指定 X123DBVR，禁用 X123DBVR']){
    const {result,asks,loads}=await run([],g)
    assert(!result.ok&&result.issues[0].code==='NEED_INPUT')
    assert.equal(asks+loads,0)
  }
  const {result,asks,loads}=await run([{...plan,questions:['接口电平？']}])
  assert(!result.ok&&result.issues[0].code==='NEED_INPUT')
  assert.deepEqual([asks,loads],[1,0])
})

test('one valid suggestion cannot authorize an invalid batch or leak model links to transport',async()=>{
  for(const bad of [{...draft,ref:'U2'},{candidates:[low]},{candidates:[low,low]},
    {candidates:[low,{...high,url:'https://example.invalid/'}]},{candidates:[low,{...high,mpn:'../invalid'}]},
    {candidates:[low,{...high,package:'SOT-23-6'}]}, {candidates:[low,{...low,mpn:'X123DBVT'}]}]){
    const {result,asks,loads}=await run([plan,bad,bad])
    assert(!result.ok&&result.issues[0].code==='PROPOSAL_INVALID')
    assert.deepEqual([asks,loads],[3,0])
  }
})

test('a lock accepts only one exact order, banned orders stop before fetch',async()=>{
  const locked={...plan,parts:[{...chip,query:low.mpn},header]}
  for(const [text,p,bad] of [[goal+'，指定 '+low.mpn,locked,{candidates:[high]}],
    [goal+'，指定 '+low.mpn,locked,draft],[goal+'，禁用 '+high.mpn,plan,draft]] as const){
    const {result,loads}=await run([p,bad,bad],text)
    assert(!result.ok)
    assert.equal(loads,0)
  }
  const {result,asks,loads}=await run([locked,{candidates:[low]}],goal+'，指定 '+low.mpn)
  assert(result.ok&&result.value.candidates.length===1)
  assert.deepEqual([asks,loads],[2,2])
})

test('multiple ICs need an explicit target and all other positions remain pending',async()=>{
  const two={...plan,parts:[...plan.parts,{...chip,ref:'U2'}]}
  for(const ref of [undefined,'U4']){
    const {result,asks,loads}=await run([two],goal,ref)
    assert(!result.ok&&result.issues[0].message.includes('U2'))
    assert.deepEqual([asks,loads],[1,0])
  }
  const {result,asks,loads}=await run([two,{},draft],goal,'U2')
  assert(result.ok)
  assert.deepEqual([asks,loads],[3,3])
  const summary=sourceSummary(result.value)
  assert.deepEqual(summary.pending,['U1','J1'])
  assert.equal(summary.ref,'U2')
  assert.deepEqual(summary.candidates.map(c=>c.ok),[true,false])
  assert.equal(summary.electrical,'UNVERIFIED')
  assert.doesNotMatch(JSON.stringify(summary),/Buffer|payload|\bpdf\b|data":\[/)
})

test('package names are not order numbers and moving a locked chip to a header cannot unlock it',async()=>{
  const pkg=await run([plan,draft],goal.replace('SOT','使用 SOT'))
  assert(pkg.result.ok)
  const swapped={...plan,parts:[chip,{...header,query:low.mpn}]}
  const r=await run([swapped,draft],goal+'，指定 '+low.mpn)
  assert(!r.result.ok)
  assert.equal(r.loads,0)
})

test('CLI requires express opt-in and validates arguments before model or EDA access',()=>{
  for(const args of [[],['--online','--ref'],['--online','--online'],['--write']]){
    const out=spawnSync(process.execPath,['src/cli.ts','agent','research',goal,...args],{encoding:'utf8',env:{...process.env,WISH_PROVIDER:'auto'}})
    assert.equal(out.status,2)
    assert.match(out.stderr,/wish agent research/)
  }
})
