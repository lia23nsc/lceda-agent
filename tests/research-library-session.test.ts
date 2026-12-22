import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {checkLibraryBatch,withLibrary,type LibrarySession} from '../src/agents/research/library-session.ts'
import type {OfficialSource} from '../src/agents/research/sources.ts'

const pdf=Buffer.from('%PDF-1.7\nfixture\n%%EOF')
function source(family:string):OfficialSource{
  const mpn=family+'DBVR',url='https://www.ti.com/lit/gpn/'+family
  return {identity:{manufacturer:'TI',mpn,package:'SOT-23-5'},family,sourceUrl:url,finalUrl:url,
    order:{productPage:`https://www.ti.com/product/${family}/part-details/${mpn}`,locator:'meta '+mpn,
      pkg:'SOT-23 (DBV)',code:'DBV',count:5,sha256:'a'.repeat(64)},
    pdf,sha256:createHash('sha256').update(pdf).digest('hex'),fetchedAt:'2026-01-01T00:00:00Z',cached:false}
}
const batch=['X100','X101','X102','X103'].map(source)
const [first,second]=batch
test('lazy window for all parts, support queries cannot outlive ownership or a failed close',async()=>{
  const idle=fixture()
  await withLibrary(async()=>({ok:true,value:null,warnings:[]}),idle.io)
  assert.deepEqual(idle.log,[])
  for(const phase of ['support','close','clean']){
    const {io,state,log}=fixture(),invoke=io.invoke
    if(phase==='close')state.close=null
    io.invoke=async(id,code)=>{
      if(code.includes('const rows=[]')){log.push('support');return {lib:'system',rows:[]}}
      return invoke(id,code)
    }
    const result=await withLibrary(async(batch,support)=>{
      const [main]=await batch([first])
      assert(main.ok)
      if(phase==='support')state.project={uuid:'other'}
      return support({kind:'header',count:2,pitchMm:2.54})
    },io)
    assert(!result.ok)
    assert.equal(result.issues[0].code,phase==='close'?'CLEANUP_PENDING':phase==='support'?'IDENTITY_MISMATCH':'SOURCE_UNVERIFIED')
    assert.equal(log.filter(x=>x==='open').length,1)
    assert.equal(log.includes('support'),phase!=='support')
    assert.equal(log.includes('close new'),phase!=='support')
  }
})
const codes=(rows:Awaited<ReturnType<typeof checkLibraryBatch>>)=>rows.map(r=>r.ok?r.value.mpn:r.issues[0].code)
function fixture(){
  const log:string[]=[]
  const state={id:'new',project:undefined as unknown,ready:'notLoaded',login:'ready',read:0,
    before:[{sessionId:'old',status:'alive'}] as unknown,after:[] as unknown,close:{status:'closed'} as unknown}
  const io:LibrarySession={
    list:async()=>{const first=!log.length;log.push('list');return first?state.before:state.after},
    open:async()=>{log.push('open');return state.id},
    close:async id=>{log.push('close '+id);return state.close},
    invoke:async(id,code)=>{
      assert.equal(id,'new')
      if(code.includes('getUserInfo')){log.push('login');return state.login}
      if(code.includes('getCurrentProjectInfo')){
        log.push('guard')
        return new Function('eda','return (async()=>{'+code+'})()')({dmt_Project:{
          getCurrentProjectInfo:()=>state.project,getReadyState:()=>state.ready}})
      }
      const mpn=batch[state.read++].identity.mpn
      log.push('start '+mpn)
      assert(code.includes('lib_Device.search')&&code.includes(mpn))
      await Promise.resolve()
      log.push('end '+mpn)
      const pins=['A','B','GND','Y','VCC'].map((name,i)=>({name,number:String(i+1)}))
      return {mpn,libraryUuid:'system',deviceUuid:'dev',symbolUuid:'sym',footprintUuid:'fp',manufacturers:['TI'],
        orders:[mpn],suppliers:['LCSC'],codes:['C123456'],packages:['SOT-23-5'],pins,
        pads:pins.map(({number:num},i)=>({num,x:i*2,y:0,w:1,h:1}))}
    }
  }
  return {io,state,log}
}

test('invalid batch or even one malformed candidate never contacts EDA',async()=>{
  const {io,log}=fixture()
  const extra={...first,lcsc:'C123456'}
  for(const input of [[],[...batch,first],Array(2),[first,null],[extra],[{...first,order:{...first.order,count:null}}],
    [{...first,sha256:'0'.repeat(64)}],[first,{...second,identity:{...second.identity,mpn:'C123456'},family:'C'}]]){
    const results=await checkLibraryBatch(input as OfficialSource[],io)
    assert(results.length>0&&codes(results).every(c=>c==='INPUT_INVALID'))
  }
  assert.deepEqual(log,[])
})

test('never invokes or closes a reused session and refuses unverifiable session lists',async()=>{
  for(const before of [null,[{}],[{sessionId:'old',status:'alive'}]]){
    const {io,log,state}=fixture();state.before=before;state.id='old'
    assert.deepEqual(codes(await checkLibraryBatch([first],io)),['IDENTITY_MISMATCH'])
    assert.deepEqual(log,Array.isArray(before)&&'sessionId' in before[0]?['list','open']:['list'])
  }
})

test('changes to the caller list after validation cannot expand or redirect a batch',async()=>{
  const {io,state}=fixture()
  const entry={...first,identity:{...first.identity},order:{...first.order}},input=[entry]
  const pending=checkLibraryBatch(input,io)
  entry.identity.mpn='X100OTHER'
  entry.order.count=8
  input.push(...batch)
  assert.deepEqual(codes(await pending),[first.identity.mpn])
  assert.equal(state.read,1)
})

test('project, uncertain ownership or loading invalidates the entire batch and preserves the window',async()=>{
  for(const phase of [0,1,2])for(const problem of ['uuid','projectUuid','unknown','ready','throw']){
    const {io,state,log}=fixture(),invoke=io.invoke
    io.invoke=async(id,code)=>{
      if(state.read===phase&&code.includes('getCurrentProjectInfo')){
        if(problem==='throw')throw Error('private')
        if(problem==='ready')state.ready='loading'
        else state.project={[problem]:'owned'}
      }
      return invoke(id,code)
    }
    const rows=await checkLibraryBatch([first,second],io)
    assert.deepEqual(codes(rows),['IDENTITY_MISMATCH','IDENTITY_MISMATCH'])
    assert.equal(state.read,phase)
    assert(!log.some(s=>s.startsWith('close'))&&!JSON.stringify(rows).includes('private'))
  }
})

test('a close error, uncertain acknowledgement or still-live session cancels all prior matches',async()=>{
  for(const problem of ['throw','wrong-id','status','alive','bad-list','missing-id']){
    const {io,state,log}=fixture()
    if(problem==='throw')io.close=async()=>{log.push('close new');throw Error('private')}
    if(problem==='wrong-id')state.close={sessionId:'old',status:'closed'}
    if(problem==='status')state.close={status:'closing'}
    if(problem==='alive')state.after=[{sessionId:'new',status:'alive'}]
    if(problem==='bad-list')state.after=null
    if(problem==='missing-id')state.after=[{}]
    const rows=await checkLibraryBatch([first,second],io)
    assert.deepEqual(codes(rows),['CLEANUP_PENDING','CLEANUP_PENDING'])
    assert.equal(log.filter(x=>x==='close new').length,1)
    assert.equal(log.at(-1),'list')
  }
})

test('unavailable login or failed library reads still close after checking ownership',async()=>{
  for(const login of ['notLoggedIn','ready']){
    const {io,state,log}=fixture(),invoke=io.invoke
    state.login=login
    io.invoke=async(id,code)=>{if(code.includes('lib_Device.search'))throw Error('private');return invoke(id,code)}
    const rows=await checkLibraryBatch([first],io)
    assert.deepEqual(codes(rows),['SOURCE_UNVERIFIED'])
    assert.deepEqual(log.slice(-3),['guard','close new','list'])
    assert(!JSON.stringify(rows).includes('private'))
  }
})

test('one transient read can retry after checking the window, a changed window never retries',async()=>{
  for(const changed of [false,true]){
    const {io,state,log}=fixture(),invoke=io.invoke
    let reads=0
    io.invoke=async(id,code)=>{
      if(code.includes('lib_Device.search')&&++reads===1){
        if(changed)state.project={uuid:'unrelated'}
        throw Error('private')
      }
      return invoke(id,code)
    }
    const [r]=await checkLibraryBatch([first],io)
    assert.equal(reads,changed?1:2)
    if(changed)assert(!r.ok&&r.issues[0].code==='IDENTITY_MISMATCH'&&!log.includes('close new'))
    else assert(r.ok&&r.warnings[0].code==='LIBRARY_READ_RETRIED'&&log.includes('close new'))
  }
})

test('four candidates use a single fresh session sequentially, preserving individual failures and prior windows',async()=>{
  const {io,state,log}=fixture(),invoke=io.invoke
  state.after=[{sessionId:'old',status:'alive'},{sessionId:'new',status:'closed'}]
  io.invoke=async(id,code)=>{
    const value=await invoke(id,code)
    return code.includes(second.identity.mpn)?{error:'unique'}:value
  }
  const rows=await checkLibraryBatch(batch,io)
  assert.deepEqual(codes(rows),batch.map((s,i)=>i===1?'SOURCE_CONFLICT':s.identity.mpn))
  assert.deepEqual(log.filter(x=>x!=='guard'),['list','open','login',...batch.flatMap(({identity:{mpn}})=>
    ['start '+mpn,'end '+mpn]),'close new','list'])
  assert.equal(log.at(-3),'guard')
})
