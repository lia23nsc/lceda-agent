import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {stackRouteFixture} from './research-pcb-stack-route-fixture.ts'
import {projectWindow} from '../src/agents/research/project-window.ts'

async function inspectionFixture(fault=''){
  const f=await stackRouteFixture(),run=await f.run();assert(run.ok)
  const {plan,placed,reading,ids,raw:data}=run.value,{target,state,eda}=f
  const snapshot={plan,placed,reading,ids,data,target:target.stack!.target,binding:target.binding,options:f.options}
  const actions:string[]=[]
  let active=false
  Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
  Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
    getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
    openProject:(id:string)=>{state.project=fault==='other'?'someone-else':id;state.active=snapshot.target.pageUuid;return true}})
  const io={list:async()=>[{sessionId:fault==='peer'&&actions.includes('close:inspect')?'replaced':'user',status:'ready'},
      ...(active?[{sessionId:'inspect',status:'ready'}]:[])],
    open:async()=>{state.project='';active=true;actions.push('open');return 'inspect'},
    close:async(id:string)=>{actions.push('close:'+id);assert.equal(id,'inspect');if(fault==='close')throw Error('close')
      active=false;return {status:'closed',sessionId:id}},
    invoke:async(id:string,code:string)=>{assert.equal(id,'inspect');return f.read(code)}}
  f.events.length=0
  return {...f,io,actions,snapshot}
}

test('切到他人工程时不能关窗或写板，必须保留清理待确认状态',async()=>{
  const f=await inspectionFixture('other')
  let pending=false
  await assert.rejects(projectWindow(f.io,new Set(),p=>{pending=p},async w=>{await w.reopen(f.snapshot.target.projectId)}))
  assert(pending);assert.deepEqual(f.actions,['open']);assert.deepEqual(f.writes(),[])
})

test('原有会话被替换时即使检查窗已关闭也不得放行',async()=>{
  const f=await inspectionFixture('peer')
  const {inspectRetention}=await import('../src/agents/research/pcb-stack-retention.ts')
  const result=await inspectRetention(f.target,f.snapshot,new Set(['route']),f.io,()=>{})
  assert.deepEqual(f.actions,['open','close:inspect']);assert.deepEqual(f.writes(),[])
  assert(!result.ok&&result.issues[0].code==='CLEANUP_PENDING')
})

test('只读核对正常工程并区分完整保留、全缺、部分缺铜与关闭失败',async()=>{
  const {inspectRetention}=await import('../src/agents/research/pcb-stack-retention.ts')
  for(const fault of ['retained','missing','partial','close','wrong-line']){
    const f=await inspectionFixture(fault),records:string[]=[]
    if(fault==='missing')f.pours.length=f.poured.length=0
    if(fault==='partial')f.poured.pop()
    if(fault==='wrong-line')f.traces[0].primitiveId+='replaced'
    const result=await inspectRetention(f.target,f.snapshot,new Set(['route']),f.io,name=>records.push(name))
    assert.deepEqual(f.actions,['open','close:inspect']);assert.deepEqual(f.writes(),[])
    if(fault==='retained'||fault==='missing'){
      assert(result.ok,JSON.stringify(result));assert.equal(result.value,fault==='retained'?'RETAINED':'POUR_ONLY')
      assert(records.includes('inspect-live')&&records.at(-1)==='inspect-closed')
    }else assert(!result.ok&&result.issues[0].code===(fault==='close'?'CLEANUP_PENDING':'REPLAY_MISMATCH'),fault)
  }
})

test('五份输入一致也须复算报告，禁止沿用被替换的离线结论',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'stack-proof-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex')
  const inputs=Object.fromEntries(['intent-stack-route','pcb-pass','stack-routed','stack-poured','stack-finish-stopped'].map(name=>{
    const path=join(dir,name+'.json');writeFileSync(path,JSON.stringify({name}))
    return [name,hash(readFileSync(path))]
  }))
  const f=await stackRouteFixture(),result=await f.run();assert(result.ok)
  const {verifyStackReturn}=await import('../src/agents/research/pcb-stack-return.ts')
  const {plan,input,observed}=result.value
  const report=verifyStackReturn(plan,input,observed);assert(report.ok)
  const proof={mode:'offline',inputs,report:hash(JSON.stringify(report))}
  const {verifyReplayProof}=await import('../scripts/pcb-stack-recover.ts')
  verifyReplayProof(dir,proof,report)
  assert.throws(()=>verifyReplayProof(dir,{...proof,report:hash(JSON.stringify(report.value))},report))
  assert.throws(()=>verifyReplayProof(dir,proof,{...report,warnings:report.warnings.length?[]:[{...report.warnings[0]}]}))
  assert.throws(()=>verifyReplayProof(dir,proof,report.value as unknown as typeof report))
  assert.throws(()=>verifyReplayProof(dir,{...proof,report:hash('{}')},report))
  assert.throws(()=>verifyReplayProof(dir,{...proof,inputs:{}},report))
  assert.throws(()=>verifyReplayProof(dir,{...proof,mode:'live'},report))
  writeFileSync(join(dir,'stack-poured.json'),'{}')
  assert.throws(()=>verifyReplayProof(dir,proof,report))
})

test('同一有效工程的审计须绑定现场、关窗、分类和回放摘要，禁止混用',async()=>{
  const {inspectRetention}=await import('../src/agents/research/pcb-stack-retention.ts')
  const {verifyInspection}=await import('../scripts/pcb-stack-recover.ts')
  for(const missing of [false,true]){
    const f=await inspectionFixture()
    if(missing)f.pours.length=f.poured.length=0
    const records:Record<string,unknown>={}
    const seen=new Set(['route'])
    const live=await inspectRetention(f.target,f.snapshot,seen,f.io,(name,value)=>{records[name]=value})
    assert(live.ok)
    const verified={inputs:{test:'1'.repeat(64)},report:'2'.repeat(64)}
    records['inspect-source']={verified,target:f.snapshot.target,binding:f.target.binding}
    records['inspect-pass']={classification:live.value,closed:true,verified}
    const check=()=>verifyInspection(records,f.snapshot,seen,verified)
    assert.deepEqual(check(),{classification:live.value,sessionId:'inspect'})
    for(const [name,change] of [['inspect-pass',{closed:false}],['inspect-pass',{classification:missing?'RETAINED':'POUR_ONLY'}],
      ['inspect-open',{sessionId:'route'}],['inspect-source',{verified:{}}],['inspect-sample',{data:{}}],
      ['inspect-live',{ids:{}}],['inspect-open',{projectId:'other'}]] as const){
      const saved=records[name] as object
      records[name]={...saved,...change};assert.throws(check,name);records[name]=saved
    }
    records['inspect-stopped']={};assert.throws(check)
    delete records['inspect-stopped'];delete records['inspect-closed'];assert.throws(check)
    assert.deepEqual(f.writes(),[])
  }
})

test('resume 禁止未关闭的审计和来源不符的回执触发 EDA，保留旧记录',async t=>{
  const root=mkdtempSync(join(tmpdir(),'stack-resume-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const audit=join(root,'inspect-pass.json'),failed=join(root,'inspect-stopped.json')
  writeFileSync(audit,JSON.stringify({closed:false,classification:'RETAINED'}))
  writeFileSync(failed,'{}')
  const calls:string[]=[],invoke=async()=>{calls.push('EDA');throw Error('unexpected EDA')}
  const {resumeStackCopy}=await import('../scripts/pcb-stack-recover.ts')
  const result=await resumeStackCopy([root,root,root,root,root],root,root,{list:invoke,open:invoke,close:invoke,invoke})
  assert(!result.ok&&result.issues[0].code==='REPLAY_MISMATCH')
  assert.deepEqual(calls,[]);assert.equal(readFileSync(failed,'utf8'),'{}')
})

test('来源不符时写入独立拒绝审计，重复目录不得覆盖，EDA 零调用',async t=>{
  const root=mkdtempSync(join(tmpdir(),'stack-inspect-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const audit=join(root,'audit'),bad=join(root,'unknown'),calls:string[]=[]
  const invoke=async()=>{calls.push('EDA');throw Error('unexpected EDA')}
  const {inspectStackCopy}=await import('../scripts/pcb-stack-recover.ts')
  const inspect=()=>inspectStackCopy([bad,bad,bad,bad,bad],bad,audit,{list:invoke,open:invoke,close:invoke,invoke})
  const result=await inspect()
  assert(!result.ok&&result.issues[0].code==='REPLAY_MISMATCH')
  const file=join(audit,'inspect-stopped.json'),stopped=readFileSync(file,'utf8')
  assert.equal(JSON.parse(stopped).opened,false)
  const again=await inspect();assert(!again.ok&&again.issues[0].code==='INPUT_INVALID')
  assert.equal(readFileSync(file,'utf8'),stopped);assert.deepEqual(calls,[])
})
