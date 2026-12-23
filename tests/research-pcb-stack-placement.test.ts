import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {pairFailure,readSingleEnded} from '../src/agents/research/pcb-differential.ts'
import {planPlacement} from '../src/agents/research/pcb-placement.ts'
import {buildPcb} from '../src/agents/research/pcb-project.ts'
import {pcbScope,readPcb,transferPcb} from '../src/agents/research/pcb-transfer.ts'
import {pcbFixture} from './research-pcb-fixture.ts'
import {stackPcbFixture} from './research-pcb-stack-seed-fixture.ts'

test('四层布局只允许同一已复核工程、PCB、原理图、地网络和层序，不从层数推断授权',async()=>{
  const {target,seed,request,read,writes}=await stackPcbFixture()
  const input={...request,design:target.input.design,stack:seed},snapshot=request.snapshot
  assert.deepEqual(snapshot.layers.copperOrder,[1,15,16,2])
  assert(planPlacement(input).ok)
  assert(!planPlacement({...input,stack:undefined}).ok)
  assert(!(await readPcb({...target,stack:undefined},read)).ok)
  for(const value of [{projectId:'other'},{schematicUuid:'other'},{pcbUuid:'other'},
    {layers:{...snapshot.layers,copperOrder:[1,16,15,2]}}])assert(!planPlacement({...input,snapshot:{...snapshot,...value}}).ok)
  seed.input.ground='OTHER'
  assert(!planPlacement(input).ok)
  assert.deepEqual(writes(),[])
})

test('双层布线与四层布线授权互斥，检查后续差分对登记与同次实际物理行',async()=>{
  const f=await stackPcbFixture(),dual=await pcbFixture()
  assert.throws(()=>pcbScope(f.target,true))
  assert.throws(()=>pcbScope(dual.target,'stack'))
  const pairs:unknown[]=[]
  Object.assign(f.eda,{pcb_Drc:{getAllDifferentialPairs:()=>pairs}})
  const run=()=>readSingleEnded(f.read,pcbScope(f.target,'stack')+'await check();return physical;')
  assert.deepEqual(await run(),f.current)
  pairs.push({})
  await assert.rejects(run(),e=>{const gate=pairFailure(e);return gate?.ok===false&&gate.issues[0].code==='DIFFERENTIAL_REQUIRED'})
  assert.deepEqual(f.writes(),[])
})

test('四层板无写前记录不得导入，摆放过程中或保存后叠层漂移即停，重开只读复核',async()=>{
  for(const phase of ['log','before','move','save','reopen']){
    const {target,read,run,check,current,eda,writes,events,pads,attrs,components}=await stackPcbFixture()
    const drift=()=>current.phys.pop()
    if(phase==='log'){
      for(const items of [pads,attrs,components])items.length=0
      Object.assign(eda.pcb_Document,{importChanges:()=>{events.push('import');return true}})
      assert(!(await transferPcb(target,{read})).ok&&!events.includes('import'))
      continue
    }
    if(phase==='before')current.stack.stackup.layers[1].permittivity++
    const {modify}=eda.pcb_PrimitiveComponent,{save}=eda.pcb_Document
    eda.pcb_PrimitiveComponent.modify=(id,pose)=>{if(phase==='move')drift();return modify(id,pose)}
    eda.pcb_Document.save=()=>{if(phase==='save')drift();return save()}
    const result=await run()
    assert.equal(result.ok,phase==='reopen',phase)
    if(phase==='before')assert.deepEqual(writes(),[])
    if(phase==='move')assert.equal(writes().length,2)
    if(phase==='save')assert.equal(writes().at(-1),'save')
    if(result.ok){
      const before=writes()
      assert((await check(result.value)).ok)
      drift()
      assert(!(await check(result.value)).ok)
      assert.deepEqual(writes(),before)
    }
  }
})

test('四层独立窗口保存及重开双留证，到布局为止，不调用双层布线和制造',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'stack-place-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const fault of ['binding','page','seed','routing','owner','drift','ok']){
    const {target,seed,owner,current,components,pads,attrs,request:{board,ports},eda,state,read,events}=await stackPcbFixture()
    const all=components.splice(0),metal=pads.splice(0),labels=attrs.splice(0),closed:string[]=[],dir=join(root,fault)
    const {via,finish,...rules}=seed.input.rules
    if(fault==='binding')target.binding.schematicUuid='f'.repeat(16)
    if(fault==='page')target.binding.pages[0].pageUuid='f'.repeat(16)
    if(fault==='seed')seed.saved.sessionId=seed.reopened.sessionId
    if(fault==='owner')owner.teamUuid='other'
    let round=0,active=''
    Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
    Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
      getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
      openProject:(id:string)=>{state.project=id;state.active=seed.target.pageUuid;return true}})
    Object.assign(eda.pcb_Document,{importChanges:()=>{
      events.push('import');components.push(...all);pads.push(...metal);attrs.push(...labels);return true
    }})
    const io={list:async()=>[],open:async()=>{
      assert(!active);state.project='';round++
      if(round===2&&fault==='drift')current.phys.pop()
      return active='board'+round
    },close:async(id:string)=>{assert.equal(id,active);closed.push(id);active='';return {sessionId:id,status:'closed'}},
      invoke:async(id:string,code:string)=>{assert.equal(id,active);return read(code)}}
    const result=await buildPcb(target,{board,ports,...(fault==='routing'?{rules}:{})},dir,io)
    const count=fault==='owner'?1:['drift','ok'].includes(fault)?2:0
    assert.equal(round,count,fault+JSON.stringify(result.ok?'':result.issues))
    assert.equal(closed.length,count)
    assert.equal(events.filter(e=>e==='import').length,count===2?1:0)
    assert.equal(result.ok,fault==='ok')
    assert.equal(existsSync(join(dir,'pcb-pass.json')),result.ok)
    assert.equal(existsSync(join(dir,'pcb-stack-verified.json')),result.ok)
    if(result.ok){
      assert(!('route' in result.value))
      for(const [i,stage] of ['saved','reopened'].entries()){
        const raw=JSON.parse(readFileSync(join(dir,'pcb-stack-'+stage+'.json'),'utf8'))
        assert.deepEqual(raw,{...seed.saved,sessionId:closed[i]})
      }
    }
  }
})
