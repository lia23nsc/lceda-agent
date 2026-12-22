import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {LlmProvider} from '../src/agent/types.ts'
import {researchParts,sourceSummary} from '../src/agents/research/plan.ts'
import {collectSources,type SourceQuery} from '../src/agents/research/sources.ts'

const goal='TI 信号处理，2.8V 供电，SOT-23-5 封装'
const chip={ref:'U3',query:'MODEL-GUESS',purpose:'处理信号'}
const port={ref:'J1',query:'HDR4',purpose:'输入排针'}
const plan={title:'信号板',modules:['信号处理'],questions:[],parts:[chip,port]}
const bypass={ref:'C3',query:'陶瓷电容',purpose:'旁路'}
const output={...port,ref:'J2',purpose:'输出排针'}
const row=(family:string)=>({manufacturer:'TI',mpn:family+'DBVR',family,package:'SOT-23-5'})
const a=row('X123'),b=row('Y456'),c=row('Z789'),alternate={...a,mpn:a.family+'DBVT'}

async function fixture(t:TestContext){
  const prefix=join(realpathSync(tmpdir()),'research-catalog-'),cacheDir=mkdtempSync(prefix)
  t.after(()=>{if(realpathSync(cacheDir)===cacheDir&&cacheDir.startsWith(prefix))rmSync(cacheDir,{recursive:true})})
  const now=Date.now(),rows=[a,b,c,alternate]
  const cached=await collectSources(rows,{cacheDir,online:true,clock:()=>now,transport:async url=>{
    const q=rows.find(r=>url.href.endsWith('/'+r.mpn))
    const text=q?`<meta content="${q.mpn} - demo in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/${q.family}">`:'%PDF-1.7\nprivate\n%%EOF'
    return {address:'93.184.216.34',status:200,type:q?'text/html':'application/pdf',body:[Buffer.from(text)]}
  }})
  assert(cached.every(x=>x.ok))
  return async(catalog:readonly SourceQuery[],text=goal,replies:unknown[]=[plan],ref?:string,offset=0)=>{
    const prompts:string[]=[],issues:string[]=[]
    const provider:LlmProvider={id:'fixture',async complete(messages){
      prompts.push(JSON.stringify(messages))
      return {content:JSON.stringify(replies.shift()??{}),toolCalls:[],finishReason:'stop'}
    }}
    let requests=0
    const result=await researchParts(text,provider,{catalog,cacheDir,ref,online:true,clock:()=>now+offset,
      onIssue:i=>issues.push(i),transport:async()=>{requests++;throw Error('no network')}})
    assert.equal(requests,0)
    return {result,prompts,issues}
  }
}

test('only the authorized catalog supplies orders, with no candidate prompt or source request',async t=>{
  const run=await fixture(t)
  const {result,prompts}=await run([a,alternate,b,c],goal+'，禁用 '+c.family)
  assert(result.ok)
  assert.equal(prompts.length,1)
  assert.doesNotMatch(prompts[0],/X123|Y456|candidates/)
  assert.match(prompts[0],/未指定.*只写功能/)
  const summary=sourceSummary(result.value)
  assert.equal(summary.candidateOrigin,'catalog')
  assert.equal(summary.electrical,'UNVERIFIED')
  assert.deepEqual(summary.candidates.map(x=>x.query.mpn),[a.mpn,b.mpn])
  assert(summary.candidates.every(x=>x.ok))
  assert.doesNotMatch(JSON.stringify(summary),/private|MODEL-GUESS/)
})

test('locks only admit the exact visible chip even with an explicit ref',async t=>{
  const run=await fixture(t),locked=goal+'，指定 '+a.mpn
  const fixed={...plan,parts:[{...chip,query:a.mpn},port]}
  const {result}=await run([a,b],locked,[fixed])
  assert(result.ok)
  assert.deepEqual(result.value.candidates.map(x=>x.query.mpn),[a.mpn])
  assert(!(await run([alternate,b],locked,[fixed])).result.ok)
  const swapped={...plan,parts:[chip,{...port,query:a.mpn}]}
  for(const ref of ['U3','J1'])assert(!(await run([a,b],locked,[swapped],ref)).result.ok)
})

test('empty, duplicate, expired, untrusted and insufficient catalogs never fall back to model orders',async t=>{
  const run=await fixture(t)
  for(const rows of [[],[a],[a,a],[a,alternate],[a,{...b,manufacturer:'OTHER'}],[a,{...b,package:'SC-70-5'}],
    [a,row('D456')],[a,{...b,url:'https://example.invalid'}],[a,b,c,alternate,a]]){
    const {result,prompts}=await run(rows)
    assert(!result.ok)
    assert(prompts.length<=1)
  }
  for(const text of [goal+'，禁用 '+b.mpn,goal.replace('TI','禁用 TI'),goal.replace('SOT-23-5','SOT23-6')]){
    assert(!(await run([a,b],text)).result.ok)
  }
  assert(!(await run([a,b],goal,[plan],undefined,7*86400000)).result.ok)
})

test('missing parts trigger a counted correction without disclosing orders or manufacturing extra parts',async t=>{
  const run=await fixture(t),text=goal+'，输入排针和输出排针，按手册去耦'
  const complete={...plan,parts:[chip,port,output,bypass]}
  for(const incomplete of [plan,{...plan,parts:[port,output,bypass]},{...plan,parts:[chip,port,output]}]){
    const {result,prompts,issues}=await run([a,b],text,[incomplete,complete])
    assert(result.ok)
    assert.deepEqual(result.value.design,complete)
    assert.deepEqual(issues,['INVALID_DRAFT'])
    assert.equal(prompts.length,2)
    assert.doesNotMatch(prompts[1],/X123|Y456|candidates/)
    assert.match(prompts[1],/缺少|遗漏/)
  }
  const bad=await run([a,b],text,[plan,plan])
  assert(!bad.result.ok)
  assert.equal(bad.prompts.length,2)
  const pending=await run([a,b],text,[{...plan,questions:['输入定义？']}])
  assert(!pending.result.ok&&pending.result.issues[0].code==='NEED_INPUT')
  assert.equal(pending.prompts.length,1)
})

test('explicit header counts refer to devices, not pins or repeated descriptions',async t=>{
  const run=await fixture(t),complete={...plan,parts:[chip,port,output]}
  for(const need of ['两只排针','2 个排针','四针输入排针与双针输出排针']){
    const {result,prompts,issues}=await run([a,b],goal+'，'+need,[plan,complete])
    assert(result.ok)
    assert.equal(prompts.length,2)
    assert.deepEqual(issues,['INVALID_DRAFT'])
  }
  for(const need of ['输入排针，排针间距按约定','双针排针，无需去耦']){
    const {result,prompts}=await run([a,b],goal+'，'+need)
    assert(result.ok)
    assert.equal(prompts.length,1)
  }
})

test('explicit vendor constraints cannot switch to a different manufacturer',async t=>{
  const run=await fixture(t)
  for(const name of ['厂商 NXP','厂商 Texas Parts','厂商 TI，品牌 NXP']){
    const {result,prompts}=await run([a,b],goal.replace('TI',name))
    assert(!result.ok)
    assert.equal(prompts.length,0)
  }
  assert((await run([a,b],goal.replace('TI','厂商 Texas Instruments'))).result.ok)
})

test('an extra bypass for one static supply triggers a bounded repair, never silent deletion',async t=>{
  const run=await fixture(t)
  const text='设计 TI 单个双输入正逻辑与门，3.3V 供电，同域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 四针输入排针按 B、A、VCC、GND 排列，2.54mm 双针输出排针按 GND、Y 排列。按手册去耦。'
  const complete={...plan,parts:[chip,port,output,bypass]}
  const extra={...complete,parts:[...complete.parts,{...bypass,ref:'C4'}]}
  const repaired=await run([a,b],text,[extra,complete])
  assert(repaired.result.ok)
  assert.equal(repaired.prompts.length,2)
  assert.match(repaired.prompts[1],/去耦/)
  assert.match(repaired.prompts[0],/电源脚/)
  assert.match(repaired.prompts[1],/C4/)
  assert.match(JSON.parse(repaired.prompts[1]).at(-1).content,/移除 C4/)
  assert.equal(JSON.parse(repaired.prompts[1])[2].role,'assistant')
  assert.doesNotMatch(repaired.prompts[1],/X123|Y456/)
  assert.deepEqual(repaired.result.value.design,complete)
  const failed=await run([a,b],text,[extra,extra,complete])
  assert(!failed.result.ok)
  assert.equal(failed.prompts.length,2)
  const malformed=await run([a,b],text,[{},extra,complete])
  assert(!malformed.result.ok)
  assert.equal(malformed.prompts.length,2)
})

test('ambiguous and inconsistent header roles fail while a correction is still possible',async t=>{
  const run=await fixture(t)
  const text='设计 TI 单个双输入正逻辑与门，3.3V 供电，同域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 四针输入排针按 B、A、VCC、GND 排列，2.54mm 双针输出排针按 GND、Y 排列。按手册去耦。'
  const complete={...plan,parts:[chip,port,output,bypass]}
  for(const bad of [{...port,purpose:'输入输出排针'},{...port,query:'2.54mm 3P 排针'},{...port,purpose:'输出排针'}]){
    const r=await run([a,b],text,[{...complete,parts:[chip,bad,output,bypass]},complete])
    assert(r.result.ok)
    assert.equal(r.prompts.length,2)
    assert.match(JSON.parse(r.prompts[1]).at(-1).content,/输入排针/)
    assert.doesNotMatch(r.prompts[1],/X123|Y456/)
    assert.deepEqual(r.result.value.design,complete)
  }
})
