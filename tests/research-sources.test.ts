import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {collectSources,matchesPackage,type SourceOptions} from '../src/agents/research/sources.ts'

const item={manufacturer:'TI',mpn:'X123DBVR',family:'X123',package:'SOT-23-5'}
const page='https://www.ti.com/product/X123/part-details/X123DBVR'
const source='https://www.ti.com/lit/gpn/X123'
const html='<meta content="X123DBVR - example in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/X123">'
const pdf=Buffer.from('%PDF-1.7\nexample\n%%EOF')
const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
function fixture(pages:Record<string,string|Buffer>={[page]:html,[source]:pdf}){
  const calls:string[]=[]
  const transport:SourceOptions['transport']=async url=>{
    calls.push(url.href)
    const data=pages[url.href]
    if(!data)throw Error('unavailable')
    return {address:'8.8.8.8',status:200,type:typeof data==='string'?'text/html':'application/pdf',body:[Buffer.from(data)]}
  }
  return {calls,options:{online:true,transport}}
}

test('rejects model URLs, malformed identities and out-of-range batches before any request',async()=>{
  const {options,calls}=fixture()
  for(const input of [[],Array(5).fill(item)]){
    const result=await collectSources(input,options)
    assert.equal(result.length,1)
    assert(!result[0].ok&&result[0].issues[0].path==='/candidates')
  }
  const injected={...item,url:source}
  const bad=[injected,{...item,family:'../abc'},{...item,mpn:'https://invalid.test/'},{...item,manufacturer:'TI.invalid'}]
  const result=await collectSources(bad,options)
  result.forEach((r,i)=>assert(!r.ok&&r.issues[0].path.startsWith('/candidates/'+i)))
  assert.deepEqual(calls,[])
})

test('does not accept a foreign order, wrong code/count, ambiguous aliases or mismatched official links',async()=>{
  for(const body of [html.replace('DBVR','DBVT'),html.replace('DBV)','DCK)'),html.replace('5 pins','6 pins'),
    html.replace('SOT-23','SOT-23-6'),html+html.replace('SOT-23','SC-70'),html+html.replace('5 pins','6 pins'),
    html.replace('/lit/gpn/X123','https://other.invalid/lit/gpn/X123')]){
    const {calls,options}=fixture({[page]:body,[source]:pdf})
    const [r]=await collectSources([item],options)
    assert(!r.ok)
    assert.deepEqual(calls,[page])
  }
  const {calls,options}=fixture()
  const result=await collectSources(['SOT-23-6','SOT-23 (DCK)','SC-70-5','SOT-23-5 / SC-70-5'].map(pkg=>({...item,package:pkg})),options)
  assert(result.every(r=>!r.ok))
  assert.deepEqual(calls,[page])
})

test('each order is verified, identical page and shared PDF fetched once in input order',async()=>{
  const second={...item,mpn:'X123DBVT'}
  const other=page.replace('DBVR','DBVT')
  const {options,calls}=fixture({[page]:html,[source]:pdf,[other]:html.replace('DBVR','DBVT')})
  const queries=[item,{...item,package:'SOT-23（DBV）'},second,{...item,package:'SOT23-5'}]
  const result=await collectSources(queries,options)
  assert.deepEqual(calls,[page,source,other])
  assert.equal(result.length,4)
  result.forEach((r,i)=>{
    assert(r.ok)
    const {order,identity,family,sha256,sourceUrl,finalUrl,pdf:bytes,cached}=r.value
    assert.equal(identity.mpn,queries[i].mpn)
    assert.equal(family,item.family)
    assert.equal(order.pkg,'SOT-23 (DBV)')
    assert.equal(order.code,'DBV')
    assert.equal(order.count,5)
    assert.equal(order.productPage,i===2?other:page)
    assert.equal(order.sha256,hash(i===2?html.replace('DBVR','DBVT'):html))
    assert(order.locator)
    assert.deepEqual([sourceUrl,finalUrl,sha256,cached],[source,source,hash(pdf),false])
    assert.deepEqual(bytes,pdf)
  })
})

test('other vendors require one exact order and do not inherit TI claims',async()=>{
  const query={manufacturer:'Demo',family:'AB',mpn:'AB-R',package:'Q8'}
  const profile={manufacturer:'Demo',url:'https://demo.invalid/parts',hosts:['demo.invalid'],format:'rows' as const}
  const row='AB-R|Q8|/data'
  for(const index of [row+'\nAB-R|Q10|/data',row+'\nAB-R|Q8|/other', 'AB|Q8|/data',row]){
    const {calls,options}=fixture({[profile.url]:index,'https://demo.invalid/data':pdf})
    const [unknown,r]=await collectSources([{...query,manufacturer:'Unknown'},query],{...options,profiles:[profile]})
    assert(!unknown.ok)
    if(index!==row){assert(!r.ok);assert.deepEqual(calls,[profile.url]);continue}
    assert(r.ok)
    assert.deepEqual(r.value.identity,{manufacturer:'Demo',mpn:'AB-R',package:'Q8'})
    assert.deepEqual([r.value.order.code,r.value.order.count,r.value.order.locator],[null,null,'row 1'])
  }
})

test('accepts TI package aliases used by the library for qualified WSON orders',async()=>{
 assert(matchesPackage('WSON (DRV)',{pkg:'WSON-6_L2.0-W2.0-P0.65-TL-EP',code:'DRV',count:6}))
 const q={manufacturer:'TI',mpn:'TMP117AIDRVR',family:'TMP117',package:'WSON (DRV)'}
 const page='https://www.ti.com/product/TMP117/part-details/TMP117AIDRVR'
 const source='https://www.ti.com/lit/gpn/TMP117'
 const html='<meta content="TMP117AIDRVR - sensor in a WSON (DRV) package with 6 pins"><a href="/lit/gpn/TMP117">'
 const pdf=Buffer.from('%PDF-1.7\nexample\n%%EOF')
 const transport:SourceOptions['transport']=async url=>({address:'8.8.8.8',status:200,
   type:url.href===page?'text/html':'application/pdf',body:[url.href===page?Buffer.from(html):pdf]})
 const [r]=await collectSources([q],{online:true,transport})
 assert(r.ok)
 assert.equal(r.value.order.pkg,'WSON (DRV)')
})

test('offline by default and injected responses still pass through fetchOfficial',async()=>{
  const {options,calls}=fixture({[page]:html,[source]:Buffer.from('not a PDF')})
  const [offline]=await collectSources([item],{transport:options.transport})
  assert(!offline.ok)
  assert.deepEqual(calls,[])
  const result=await collectSources([item,item],options)
  assert(result.every(r=>!r.ok))
  assert.deepEqual(calls,[page,source])
})

test('a redirect to a different order on the same host cannot endorse a matching snippet',async()=>{
  const other=page.replace('DBVR','DBVT')
  const {options,calls}=fixture({[other]:html,[source]:pdf})
  const [r]=await collectSources([item],{online:true,transport:async(url,signal)=>url.href===page
    ?{address:'8.8.8.8',status:302,type:'text/html',body:[],location:other}:options.transport(url,signal)})
  assert(!r.ok)
  assert.deepEqual(calls,[other])
})

test('local reuse rechecks the order and actual document bytes, age and repository boundary',async()=>{
  const {options,calls}=fixture()
  const [unsafe]=await collectSources([item],{...options,cacheDir:import.meta.dirname})
  assert(!unsafe.ok)
  assert.deepEqual(calls,[])
  const cacheDir=mkdtempSync(join(tmpdir(),'source-cache-'))
  const time=Date.now()
  const cached={cacheDir,clock:()=>time}
  const [fresh]=await collectSources([item],{...options,...cached})
  assert(fresh.ok&&!fresh.value.cached)
  const [hit,conflict]=await collectSources([item,{...item,package:'SOT-23-6'}],cached)
  assert(hit.ok&&hit.value.cached&&hit.value.sha256===hash(pdf))
  assert(!conflict.ok)
  for(const offset of [-1,7*86400000]){
    const [r]=await collectSources([item],{cacheDir,clock:()=>time+offset})
    assert(!r.ok)
  }
  for(const data of [html,pdf]){
    const path=join(cacheDir,hash(data))
    writeFileSync(path,Buffer.alloc(Buffer.byteLength(data)))
    const [broken]=await collectSources([item],cached)
    assert(!broken.ok)
    writeFileSync(path,data)
  }
  assert.deepEqual(calls,[page,source])
  const refreshed=await collectSources([item],{...options,cacheDir,clock:()=>time+7*86400000})
  assert(refreshed[0].ok&&!refreshed[0].value.cached)
  assert.deepEqual(calls,[page,source,page,source])
})

test('a missing authorized catalogue gives an actionable issue before making remote requests',async()=>{
  const [r]=await collectSources([item],{})
  assert(!r.ok&&r.issues[0].code==='SOURCE_REQUIRED')
})

test('an acquisition timestamp is only valid for a fresh, explicitly injected replay',async()=>{
  const {options,calls}=fixture(),now=Date.now(),clock=()=>now
  for(const importedAt of [NaN,Infinity,now+1,now-7*86400000]){
    const [result]=await collectSources([item],{...options,clock,importedAt})
    assert(!result.ok&&result.issues[0].code==='INPUT_INVALID')
  }
  for(const req of [{online:true},{online:false,transport:options.transport}]){
    const [result]=await collectSources([item],{...req,clock,importedAt:now})
    assert(!result.ok&&result.issues[0].code==='INPUT_INVALID')
  }
  assert.deepEqual(calls,[])
  const [result]=await collectSources([item],{...options,clock,importedAt:now-5000})
  assert(result.ok&&result.value.fetchedAt===new Date(now-5000).toISOString())
})
