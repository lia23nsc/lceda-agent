import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {linkSync,mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync,symlinkSync,truncateSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {importSources} from '../src/agents/research/import-sources.ts'
import {collectSources} from '../src/agents/research/sources.ts'

const day=86400000,time=Date.parse('2026-06-30T09:00:00Z')
const iso=(offset=0)=>new Date(time+offset).toISOString()
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
function fixture(t:TestContext){
  const parent=realpathSync(tmpdir()),root=mkdtempSync(join(parent,'source-import-'))
  t.after(()=>{if(realpathSync(root)===root&&root.startsWith(join(parent,'source-import-')))rmSync(root,{recursive:true})})
  const cache=join(root,'cache'),index=join(root,'index.json')
  mkdirSync(cache)
  function save(file:string,url:string,text:string){
    writeFileSync(join(root,file),text)
    return {file,url,sha256:hash(text)}
  }
  const pdf=save('manual.pdf','https://www.ti.com/lit/gpn/X123','%PDF-1.7\nsample\n%%EOF')
  const items=['X123DBVR','X123DBVT'].map(mpn=>({
    query:{manufacturer:'TI',mpn,family:'X123',package:'SOT-23-5'},pdf,
    order:save(mpn+'.html','https://www.ti.com/product/X123/part-details/'+mpn,
      `<meta content="${mpn} - example in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/X123">`)
  }))
  const data={version:1,fetchedAt:iso(),items}
  const run=(raw:unknown=data,now=time)=>{
    writeFileSync(index,JSON.stringify(raw))
    return importSources(index,cache,()=>now)
  }
  return {root,index,cache,data,pdf,items,run,save}
}

test('offline import replays only declared files, shares manuals and never renews their original age',async t=>{
  const {run,cache,items,pdf}=fixture(t)
  const queries=items.map(it=>it.query)
  for(const now of [time+day,time+7*day-1]){
    const result=await run(undefined,now)
    assert(result.ok)
    assert.deepEqual(result.value,{queries,fetchedAt:iso()})
    const hit=await collectSources(queries,{cacheDir:cache,clock:()=>now})
    assert(hit.every(r=>r.ok&&r.value.cached&&r.value.sha256===pdf.sha256&&r.value.fetchedAt===iso()))
  }
  const repeat=await run({version:1,fetchedAt:iso(day),items},time+day)
  assert(repeat.ok&&repeat.value.fetchedAt===iso())
  const expired=await collectSources(queries,{cacheDir:cache,clock:()=>time+7*day})
  assert(expired.every(r=>!r.ok))
})

test('malformed manifests, excessive batches, stale or future acquisition times never write',async t=>{
  const {run,data,items,cache}=fixture(t)
  for(const raw of [{...data,version:2},{...data,token:'private'},{...data,items:[]},{...data,items:Array(5).fill(items[0])},
    {...data,items:[items[0],items[0]]},...['yesterday','2026-06-30',iso(1),iso(-7*day)].map(fetchedAt=>({...data,fetchedAt}))]){
    const r=await run(raw)
    assert(!r.ok)
    assert.doesNotMatch(JSON.stringify(r),/private/)
  }
  assert.deepEqual(readdirSync(cache),[])
})

test('reject wrong order, unexpected links, conflicting hashes or invalid PDF before caching any item',async t=>{
  const {run,data,items,cache,pdf,save}=fixture(t)
  const [first,second]=items
  for(const last of [{...second,query:{...second.query,package:'SOT-23-6'}},
    {...second,order:{...second.order,url:first.order.url}},
    {...second,order:{...second.order,url:second.order.url+'?private'}},
    {...second,order:{...second.order,file:first.order.file,sha256:first.order.sha256}},
    {...second,pdf:{...pdf,url:'https://example.invalid/doc'}},
    {...second,pdf:{...pdf,sha256:'0'.repeat(64)}},
    {...second,pdf:save('different.pdf',pdf.url,'%PDF-1.4\nchanged\n%%EOF')}]){
    assert(!(await run({...data,items:[first,last]})).ok)
  }
  Object.assign(pdf,save('broken.pdf',pdf.url,'broken'))
  assert(!(await run()).ok)
  assert.deepEqual(readdirSync(cache),[])
})

test('only bounded, ordinary sibling files outside the repository are accepted',async t=>{
  const {root,index,cache,run,pdf}=fixture(t)
  const source=join(root,pdf.file)
  for(const file of ['../manual.pdf','..\\manual.pdf','cache/../manual.pdf',source,'manual.pdf:hidden','cache']){
    pdf.file=file
    assert(!(await run()).ok)
  }
  pdf.file='manual.pdf'
  linkSync(source,join(root,'alias.pdf'))
  assert(!(await run()).ok)
  assert(!(await importSources(index,import.meta.dirname,()=>time)).ok)
  assert(!(await importSources(join(import.meta.dirname,'../package.json'),cache,()=>time)).ok)
  truncateSync(index,65537)
  assert(!(await importSources(index,cache,()=>time)).ok)
  assert.deepEqual(readdirSync(cache),[])
})

test('linked parent directory and oversized source files are rejected',async t=>{
  const {root,index,cache,run,items}=fixture(t)
  const alias=join(root,'alias')
  symlinkSync(root,alias,'junction')
  assert((await run()).ok)
  assert(!(await importSources(join(alias,'index.json'),cache,()=>time)).ok)
  assert(!(await importSources(index,join(alias,'cache'),()=>time)).ok)
  truncateSync(join(root,items[0].order.file),2*1024*1024+1)
  assert(!(await run()).ok)
})

test('a new manifest cannot hide a fresh conflicting document in the existing cache',async t=>{
  const {run,save,pdf}=fixture(t)
  assert((await run()).ok)
  Object.assign(pdf,save(pdf.file,pdf.url,'%PDF-1.4\nchanged\n%%EOF'))
  const r=await run()
  assert(!r.ok&&r.issues[0].code==='SOURCE_CONFLICT')
})

test('cache expiry is checked at import time while the replacement retains its acquisition time',async t=>{
  const {run,data,cache,save,pdf,items}=fixture(t)
  assert((await run()).ok)
  Object.assign(pdf,save(pdf.file,pdf.url,'%PDF-1.4\nupdated\n%%EOF'))
  const r=await run({...data,fetchedAt:iso(6*day)},time+8*day)
  assert(r.ok)
  const [found]=await collectSources([items[0].query],{cacheDir:cache,clock:()=>time+8*day})
  assert(found.ok&&found.value.fetchedAt===iso(6*day)&&found.value.sha256===pdf.sha256)
})

test('a shared PDF conflict blocks an unseen order before any partial cache write',async t=>{
  const {run,data,cache,save,pdf,items}=fixture(t)
  assert((await run({...data,items:[items[0]]})).ok)
  const before=readdirSync(cache)
  Object.assign(pdf,save(pdf.file,pdf.url,'%PDF-1.4\nchanged\n%%EOF'))
  const result=await run({...data,items:[items[1]]})
  assert(!result.ok&&result.issues[0].code==='SOURCE_CONFLICT')
  assert.deepEqual(readdirSync(cache),before)
})
