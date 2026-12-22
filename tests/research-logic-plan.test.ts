import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {LlmProvider} from '../src/agent/types.ts'
import {designBrief} from '../src/agents/design-brief.ts'
import {ModelFailure} from '../src/agents/model-session.ts'
import {reject,type Gate} from '../src/agents/research/fact.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'
import type {withLibrary} from '../src/agents/research/library-session.ts'
import {planLogic} from '../src/agents/research/logic-plan.ts'
import {collectSources,type OfficialSource} from '../src/agents/research/sources.ts'
import type {SupportMatch,SupportSpec} from '../src/agents/research/support-library.ts'

const goal='组合逻辑，2.8V 供电，同电源域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 四针输入排针按 A、GND、B、VCC 排列，2mm 两针输出排针按 Y、GND 排列。按原厂手册去耦。'
const table={inputs:['A','B'],outputs:['Y'],rows:[...'0010']}
const graph={gates:[{logic:'XOR',inputs:['A','B'],output:'S'},{logic:'NAND',inputs:['S','A'],output:'T'},
  {logic:'NAND',inputs:['T','T'],output:'Y'}]}
const queries=['A100','B200','C300','D400'].map(family=>({manufacturer:'TI',mpn:family+'DBVR',family,package:'SOT-23-5'}))
const good=<T>(value:T):Gate<T>=>({ok:true,value,warnings:[]})
const pins=['GND','A','B','VCC','Y']
function part(id:number,labels:string[]):LibraryMatch{
  return {mpn:queries[id]?.mpn??'PART'+id,manufacturer:'TI',package:id<4?'SOT-23-5':'PKG'+id,lcsc:'C1000'+id,
    libraryUuid:'lib',deviceUuid:'d'+id,symbolUuid:'s'+id,footprintUuid:'f'+id,pads:labels.length,
    pins:labels.map((name,i)=>({name,number:String(i+1)}))}
}
function accessory(spec:SupportSpec):SupportMatch{
  const common={source:'library' as const,description:'fixture',ratedMv:5000}
  if(spec.kind==='header')return {...part(10+spec.count,Array.from({length:spec.count},(_,i)=>String(i+1))),
    rating:{...common,...spec,ratedMa:500}}
  assert.equal(spec.kind,'bypass')
  return {...part(spec.nf,['1','2']),rating:{...common,kind:'bypass',nf:spec.nf,tolerancePct:10,dielectric:'X7R'}}
}
async function fixture(t:TestContext){
  const prefix=join(realpathSync(tmpdir()),'logic-plan-'),cacheDir=mkdtempSync(prefix),now=Date.now()
  t.after(()=>{if(realpathSync(cacheDir)===cacheDir&&cacheDir.startsWith(prefix))rmSync(cacheDir,{recursive:true})})
  const cached=await collectSources(queries,{cacheDir,online:true,clock:()=>now,transport:async url=>{
    const q=queries.find(r=>url.href.endsWith('/'+r.mpn))
    const text=q?`<meta content="${q.mpn} - demo in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/${q.family}">`:
      `%PDF-1.7\nprivate ${url.pathname}\n%%EOF`
    return {address:'93.184.216.34',status:200,type:q?'text/html':'application/pdf',body:[Buffer.from(text)]}
  }})
  assert(cached.every(c=>c.ok))
  return async({text=goal,rows=table.rows,draft=graph,fail='',days=0,count=4}={})=>{
    const events:string[]=[],prompts:string[]=[],issues:string[]=[]
    const sources={queries:queries.slice(0,count),cacheDir,clock:()=>now+days*86400000}
    const read=async({family}:OfficialSource)=>{
      events.push(family)
      if(fail==='budget'&&family==='B200')return reject('TOKEN_BUDGET','/reading','operator','超限')
      if(fail==='all'||fail==='reading'&&family==='A100')return reject('READING_UNVERIFIED','/reading','research','未核实')
      const logic=family==='B200'?'NAND':family==='D400'?'OR':'XOR'
      const reading={logic,pins,nf:logic==='NAND'?100:47,minV:family==='A100'?2.5:1.9,maxV:5.5,
        drive:fail==='drive'&&family==='D400'?'open-drain':'push-pull'}
      return good({reading,proof:[[{page:1,line:2}],[{page:2,line:3}]]})
    }
    const provider:LlmProvider={id:'fixture',async complete(messages){
      events.push('graph');prompts.push(JSON.stringify(messages))
      if(fail==='model')throw new ModelFailure('CALL_BUDGET')
      return {content:JSON.stringify(draft),toolCalls:[],finishReason:'stop'}
    }}
    const library:typeof withLibrary=async work=>{
      events.push('session')
      const result=await work(async sources=>{
        events.push(sources.map(s=>s.family).join(','))
        return sources.map(s=>good(part(queries.findIndex(q=>q.family===s.family),fail===s.family?pins.slice().reverse():pins)))
      },async spec=>{
        events.push(spec.kind==='header'?'J'+spec.count:spec.kind==='bypass'?'C'+spec.nf:'unexpected')
        if(fail==='cap'&&spec.kind==='bypass')return reject('NO_MATCH','/bypass','research','缺少件')
        return good(accessory(spec))
      },async()=>{throw Error('unexpected CLI call')})
      return fail==='close'?reject('CLEANUP_PENDING','/session','operator','关闭失败'):result
    }
    const result=await planLogic(designBrief(text),{...table,rows},sources,provider,i=>issues.push(i),{read,library})
    return {result,events,prompts,issues}
  }
}

test('表定义、接口、静态条件、单独锁料或目录失效，零模型调用且不开库',async t=>{
  const run=await fixture(t)
  for(const options of [{rows:['0']},{text:goal.replace('GND、B','GND、A')},{text:goal+'高速'},
    {text:goal+'指定 A100DBVR'},{days:8},{count:1}]){
    const {result,events}=await run(options)
    assert(!result.ok);assert.deepEqual(events,[])
  }
})

test('已核验门型才交给模型，读数预算、合成预算及真值错误均在查库前阻断',async t=>{
  const run=await fixture(t)
  for(const [fail,code] of [['budget','TOKEN_BUDGET'],['model','CALL_BUDGET'],['all','READING_UNVERIFIED']]){
    const {result,events}=await run({fail})
    assert(!result.ok&&result.issues[0].code===code)
    assert(!events.includes('session'))
    if(fail==='budget')assert.deepEqual(events,['A100','B200'])
  }
  const bad=await run({rows:[...'0001'],fail:'drive'})
  assert(!bad.result.ok&&bad.result.issues.some(e=>e.code==='TRUTH_MISMATCH'))
  assert(bad.result.issues.some(e=>e.code==='ELECTRICAL_MISMATCH'&&e.path==='/candidates/3/reading'))
  assert.deepEqual(bad.issues,['INVALID_DRAFT','INVALID_DRAFT'])
  assert(!bad.events.includes('session'))
  assert.doesNotMatch(bad.prompts[0],/\bOR\b|DBVR|private/)
})

test('真值正确但去耦与排针计入后超单页容量，在查库前阻断',async t=>{
  const run=await fixture(t)
  const gates=Array.from({length:10},(_,i)=>({logic:'NAND',inputs:i?['N'+(i-1),'N'+(i-1)]:['A','B'],output:i===9?'Y':'N'+i}))
  const {result,events}=await run({rows:[...'0001'],draft:{gates}})
  assert(!result.ok&&result.issues[0].code==='SHEET_CAPACITY')
  assert(!events.includes('session'))
})

test('缺任一功能、去耦或关窗凭据时不交付，保留损坏脚表的路径',async t=>{
  const run=await fixture(t)
  for(const [fail,code] of [['B200','PART_MISMATCH'],['cap','NO_MATCH'],['close','CLEANUP_PENDING']]){
    const {result,events}=await run({fail})
    assert(!result.ok&&result.issues.some(e=>e.code===code))
    if(fail==='B200'){
      assert(result.issues.some(e=>e.path==='/candidates/1/library'))
      assert(!events.includes('J4'))
    }
  }
})

test('不同功能一次批查，按功能比较余量，同一件与去耦按任务复用，保留拒选记录',async t=>{
  const run=await fixture(t)
  for(const fail of ['','reading','C300']){
    const {result,events,prompts}=await run({fail})
    assert(result.ok,JSON.stringify(result))
    const {design,choices,candidates}=result.value
    assert.equal(design.library.size,8)
    assert.deepEqual(events,['A100','B200','C300','D400','graph','session',fail==='reading'?'B200,C300':'A100,B200,C300','J4','J2','C47','C100'])
    assert.deepEqual(choices.map(c=>[c.ref,c.selected.mpn]),[['U1',fail==='C300'?'A100DBVR':'C300DBVR'],['U2','B200DBVR'],['U3','B200DBVR']])
    assert.equal(choices[0].reasons.verified.length,fail?1:2)
    assert.equal(choices[1].reasons.verified.length,1)
    assert.equal(candidates.filter(c=>c.selected).length,2)
    assert.equal(candidates.length,4)
    if(fail)assert(result.warnings.some(w=>w.path===`/candidates/${fail==='reading'?'0/reading':'2/library'}`))
    assert.doesNotMatch(prompts[0],/DBVR|private/)
    assert.doesNotMatch(JSON.stringify(result),/private|Buffer|"pdf"/)
  }
})
