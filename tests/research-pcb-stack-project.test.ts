import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{type TestContext} from 'node:test'
import {buildPcb} from '../src/agents/research/pcb-project.ts'
import {boardReadCost} from '../src/agents/research/command.ts'
import {finishStackPcb,recoverStackPours} from '../src/agents/research/pcb-stack-project.ts'
import {routeStackPcb} from '../src/agents/research/pcb-stack-route-run.ts'
import {prepareStackSignals} from '../src/agents/research/pcb-stack-signal-evidence.ts'
import {receipts} from '../src/agents/research/project-window.ts'
import {mockManufacture,packageData} from './research-pcb-fab-fixture.ts'
import {stackRouteFixture} from './research-pcb-stack-route-fixture.ts'
import {stackPcbFixture} from './research-pcb-stack-seed-fixture.ts'
import {signalGroupFixture} from './research-pcb-signal-groups-fixture.ts'

async function fixture(t:TestContext,count:4|6|8=4){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'stack-project-'))),dir=join(root,'pcb')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=(name:string)=>join(dir,name+'.json'),get=(name:string)=>JSON.parse(readFileSync(file(name),'utf8'))
  const f=await stackRouteFixture(count),fresh=await stackPcbFixture(count)
  const {target,components,pads,attrs,lines,eda,state,events,request:{board,ports}}=f
  for(const list of [components,pads,attrs,lines])list.length=0
  Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
  Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
    getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
    openProject:(id:string)=>{state.project=id;state.active=f.seed.target.pageUuid;return true}})
  Object.assign(eda.pcb_Document,{importChanges:()=>{
    components.push(...fresh.components);attrs.push(...fresh.attrs);pads.push(...fresh.pads)
    for(const pad of pads)Object.assign(pad,{heatWelding:null})
    return true
  }})
  const history:string[]=[],calls:string[]=[],control={fault:''}
  let active='',round=0
  const io={list:async()=>control.fault==='live'?[{sessionId:'s2',status:'ready'}]:[],open:async()=>{
    assert(!active);state.project='';round++
    if(round===3&&control.fault==='changed')writeFileSync(file('closed-reopened'),'{}')
    if(round===4){
      if(control.fault==='drift')f.current.phys.pop()
      const sub=existsSync(join(dir,'recovery-01'))?'recovery-01/':''
      mockManufacture(f,packageData(get(sub+'stack-route-verified')),(name,b)=>{calls.push(name);return new Blob([new Uint8Array(b)])})
    }
    active=control.fault==='reuse'?'s2':'s'+round;history.push('open:'+active);return active
  },close:async(id:string)=>{
    assert.equal(id,active);history.push('close:'+active)
    if(control.fault==='close'+round)throw Error('private')
    if(round===4&&control.fault==='file')writeFileSync(join(dir,'build','fab','bom.xlsx'),'changed')
    if(round===4&&control.fault==='report')writeFileSync(file('stack-route-reopened'),'{}')
    active='';return {status:'closed',sessionId:id}
  },invoke:async(id:string,code:string)=>{assert.equal(id,active);return f.read(code)}}
  const meter=boardReadCost(dir,target,'simulation')
  const layout=await meter.capture(()=>buildPcb(target,{board,ports,sides:'top'},dir,io))
  assert(layout.ok&&'placement' in layout.value,JSON.stringify(layout.ok?'unexpected':layout.issues))
  const placed=layout.value
  history.length=events.length=0
  return {...f,dir,file,get,control,history,calls,placed,meter,run:()=>finishStackPcb(target,placed,f.options,dir,io),
    recover:(inspection?:{classification:'RETAINED'|'POUR_ONLY',sessionId:string})=>
      recoverStackPours(target,placed,f.options,dir,io,inspection)}
}

// Simulate an older projection checker stopping with valid copper but no save intent.
async function interrupted(t:TestContext){
  const f=await fixture(t),{target,placed,options,dir,get}=f,{projectId,pcbUuid}=target.stack.target
  const record=receipts(dir),sessionId='interrupted'
  record('intent-stack-finish',{projectId,pcbUuid,options,layoutSha256:get('pcb-stack-verified').receiptSha256})
  record('open-stack-route',{projectId,pcbUuid,sessionId});record('stack-placement-reopened',placed)
  const stopped=await routeStackPcb(target,placed,options,{sessionId,read:f.read,record:(name,value)=>{
    if(name==='intent-stack-save')throw Error('stop')
    record(name,value)
  }})
  assert(!stopped.ok&&stopped.issues[0].path==='/stack/route/save')
  const stage='/stack/return/projection/'+get('stack-routed').data.copper.lines[0].id
  record('closed-stack-route',{projectId,sessionId})
  record('stack-finish-stopped',{stage,cleanup:false,issues:[{level:'block',path:stage,code:'STACK_RETURN_UNVERIFIED'}]})
  f.events.length=0
  return f
}

test('离线还原中断回执，重复映射、来源冲突和后续写入须在开窗前拒绝',async t=>{
  const f=await interrupted(t),{dir,file,get,target,placed}=f
  const {loadStackInterruption}=await import('../src/agents/research/pcb-stack-project.ts')
  const load=()=>loadStackInterruption(dir,target.stack)
  const good=load();assert(good.ok)
  assert.deepEqual(good.value.target.input.design,target.input.design)
  assert.deepEqual(good.value.snapshot.placed,placed)
  assert.deepEqual(good.value.snapshot.data,get('stack-poured').data)
  const {report}=good.value
  assert.equal(report.ok,true,'回放摘要应包含完整的回流核验结果')
  assert(Array.isArray(report.warnings))
  assert.equal(report.value.net,'GND')
  for(const field of ['mapping','library','seed','extra']){
    const source=get('pcb-source'),{design}=source.input
    if(field==='mapping')design.compiled.mapping.push(design.compiled.mapping[0])
    if(field==='library')design.library.push(design.library[0])
    if(field==='seed')source.stack.target.projectId='other'
    if(field==='extra')source.spurious=true
    const old=readFileSync(file('pcb-source'))
    writeFileSync(file('pcb-source'),JSON.stringify(source))
    const bad=load();assert(!bad.ok&&bad.issues[0].code==='REPLAY_MISMATCH',field)
    writeFileSync(file('pcb-source'),old)
  }
  writeFileSync(file('intent-stack-save'),'{}')
  const bad=load();assert(!bad.ok&&bad.issues[0].code==='WRITE_UNCERTAIN')
  assert.deepEqual(f.history,[]);assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
})

test('恢复须有原始投影失败、关窗、未保存、同一布局与线孔回执，现场变化一律零写入',async t=>{
  for(const fault of ['close','stage','intent','changed','plan','via','line','missing-via','missing-line','fake-success','orphan-export','partial','fill','changed-pad','pair','live']){
    const f=await interrupted(t),{get,file}=f
    const alter=(name:string,fields:object)=>writeFileSync(file(name),JSON.stringify({...get(name),...fields}))
    if(fault==='close')alter('closed-stack-route',{sessionId:'other'})
    if(fault==='stage')alter('stack-finish-stopped',{stage:'/stack/pour/write'})
    if(fault==='intent')writeFileSync(file('intent-stack-save'),'{}')
    if(fault==='changed')alter('intent-stack-finish',{options:{...f.options,minNeckMil:1}})
    if(fault==='plan')alter('intent-stack-route',{expected:{}})
    if(fault==='via')f.vias[0].diameter++
    if(fault==='missing-via')assert(f.vias.pop())
    if(fault==='fake-success')writeFileSync(file('stack-finish-pass'),'{}')
    if(fault==='orphan-export')writeFileSync(file('pcb-fabrication'),'{}')
    if(fault==='missing-line')assert(f.traces.pop())
    if(fault==='line')f.traces[0].primitiveId+='x'
    if(fault==='changed-pad')f.pads[0].x++
    if(fault==='pair')Object.assign(Reflect.get(f.eda,'pcb_Drc'),{getAllDifferentialPairs:()=>[{}]})
    if(fault==='live')f.control.fault='live'
    if(fault!=='partial')f.pours.length=0
    if(fault!=='fill')f.poured.length=0
    assert(!(await f.recover()).ok,fault);assert.deepEqual(f.writes(),[],fault);assert.deepEqual(f.calls,[])
  }
})

test('检查后铜形变化不能切换恢复分支或触发写入',async t=>{
  for(const classification of ['RETAINED','POUR_ONLY'] as const){
    const f=await interrupted(t)
    if(classification==='RETAINED')f.pours.length=f.poured.length=0
    const r=await f.recover({classification,sessionId:'inspection'})
    assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
    assert(!r.ok&&r.issues[0].code==='REPLAY_MISMATCH')
    assert.deepEqual(f.history,['open:s3','close:s3'])
  }
})

test('重开已持久化的完整铜形不重画、不保存，只允许独立核对和制造一次',async t=>{
  const f=await interrupted(t),old=f.get('stack-finish-stopped')
  const [r,duplicate]=await Promise.all([f.recover(),f.recover()])
  assert(r.ok,JSON.stringify(r.ok?'':r.issues));assert(!duplicate.ok)
  assert.deepEqual(f.writes(),[])
  assert.deepEqual(f.calls,['gerber','bom','pickplace'])
  assert.deepEqual(f.history,['open:s3','close:s3','open:s4','close:s4'])
  assert.deepEqual(f.get('stack-finish-stopped'),old)
  assert(!existsSync(f.file('recovery-01/intent-stack-save')))
  assert(!existsSync(f.file('recovery-01/stack-saved')))
  assert.deepEqual(f.get('recovery-01/stack-route-verified').raw,f.get('stack-poured').data)
  assert(!(await f.recover()).ok);assert.equal(f.history.length,4)
})

test('仅补全丢失的铺铜，线孔不重建，保存、独立重开和制造只执行一次并保留失败证据',async t=>{
  const f=await interrupted(t),old=f.get('stack-finish-stopped')
  f.pours.length=f.poured.length=0
  const [r,duplicate]=await Promise.all([f.recover(),f.recover()])
  assert(r.ok,JSON.stringify(r.ok?'':r.issues));assert(!duplicate.ok)
  assert.deepEqual(f.writes(),['pour','pour','rebuild','save'])
  assert.deepEqual(f.history,['open:s3','close:s3','open:s4','close:s4'])
  assert.deepEqual(f.get('stack-finish-stopped'),old);assert.deepEqual(f.calls,['gerber','bom','pickplace'])
  assert.deepEqual(f.get('recovery-01/stack-finish-pass').fabrication,r.value.fabrication)
  assert(!(await f.run()).ok);assert(!(await f.recover()).ok);assert.equal(f.history.length,4)
})

test('四层整板不接受缺失、错配或重复的布局与关窗回执，拒绝已有写入意图',async t=>{
  const f=await fixture(t)
  for(const [name,key,value] of [['pcb-source','pcbUuid','other'],['pcb-saved','ok',false],['intent-pcb-save','outlineId','other'],
    ['pcb-placement','ids',[]],['pcb-pass','attributes',[]],['closed-saved','projectId','wrong'],['open-reopened','sessionId','s1'],
    ['pcb-stack-saved','phys',[]],['pcb-stack-reopened','sessionId','s1'],['pcb-stack-verified','receiptSha256','bad']] as const){
    const raw=f.get(name);writeFileSync(f.file(name),JSON.stringify({...raw,[key]:value}))
    assert(!(await f.run()).ok,name);assert.deepEqual(f.history,[]);assert(!existsSync(f.file('intent-stack-finish')))
    writeFileSync(f.file(name),JSON.stringify(raw))
  }
  const saved=f.file('pcb-saved')
  writeFileSync(saved,'{"ok":false,"ok":true}')
  assert(!(await f.run()).ok);assert.deepEqual(f.history,[])
  writeFileSync(saved,'{"ok":true}')
  writeFileSync(f.file('intent-stack-route'),'{}');assert(!(await f.run()).ok)
  assert.deepEqual(f.history,[]);assert.deepEqual(f.writes(),[])
})

test('布线前重新核对实际板和会话，复用布局窗口禁止操作或误关',async t=>{
  for(const fault of ['reuse','moved','erc','stack']){
    const f=await fixture(t);f.control.fault=f.state.fault=fault
    if(fault==='moved')f.pads[0].x++
    if(fault==='stack')f.current.phys.pop()
    const result=await f.run();assert(!result.ok,fault)
    assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
    assert.deepEqual(f.history,fault==='reuse'?['open:s2']:['open:s3','close:s3'])
    assert.equal(result.issues[0].code==='CLEANUP_PENDING',fault==='reuse')
  }
})

test('旧窗口仍活跃、开窗时布局关闭证据变化，均在布线写入前停止',async t=>{
  for(const fault of ['live','changed']){
    const f=await fixture(t);f.control.fault=fault
    const result=await f.run();assert(!result.ok,fault)
    if(fault==='live')assert.equal(result.issues[0].code,'CLEANUP_PENDING')
    assert.deepEqual(f.history,fault==='live'?[]:['open:s3','close:s3'])
    assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
  }
})

test('写入不明保留原阶段，关窗失败要求清理，均不重播',async t=>{
  for(const fault of ['throw','unknown-pour','close3','close4']){
    const f=await fixture(t);f.control.fault=f.state.fault=fault
    const result=await f.run();assert(!result.ok,fault)
    const stopped=f.get('stack-finish-stopped')
    assert.equal(stopped.cleanup,fault.startsWith('close'))
    if(stopped.cleanup)assert.equal(result.issues[0].code,'CLEANUP_PENDING')
    else assert.equal(result.issues[0].path,fault==='throw'?'/stack/route/write':'/stack/pour/write')
    assert(!JSON.stringify(stopped).includes('private'));assert(!existsSync(f.file('stack-finish-pass')))
    assert.equal(f.history.length,fault==='close4'?4:2)
    const history=f.history.slice(),writes=f.writes()
    assert(!(await f.run()).ok);assert.deepEqual(f.history,history);assert.deepEqual(f.writes(),writes)
  }
})

test('独立重开时叠层变化、关窗后制品或重开回执被替换均不通过',async t=>{
  for(const fault of ['drift','file','report']){
    const f=await fixture(t);f.control.fault=fault
    assert(!(await f.run()).ok,fault);assert(!existsSync(f.file('stack-finish-pass')))
    assert.equal(f.calls.length,fault==='drift'?0:3);assert.equal(f.history.length,4)
    assert.equal(f.get('stack-finish-stopped').cleanup,false)
  }
})

test('六层和八层整板缺失信号分组时，在开布线窗口前停止',async t=>{
  for(const count of [6,8] as const){
    const f=await fixture(t,count),r=await f.run()
    assert(!r.ok)
    assert.equal(r.issues[0].path,'/pcb/stack/signals')
    assert.deepEqual(f.history,[]);assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
  }
})

test('六层和八层整板拒绝绑定到另一叠层的有效夹具证据，仍在开窗前停止',async t=>{
  for(const count of [6,8] as const){
    const f=await fixture(t,count),other=await stackPcbFixture(count===6?8:6)
    const prepared=prepareStackSignals(other.seed,signalGroupFixture({},'I2C2','VCC','GND'))
    assert(prepared.ok)
    f.options.signalEvidence=prepared.value.evidence
    const r=await f.run()
    assert(!r.ok);assert.equal(r.issues[0].path,'/pcb/stack/signals')
    assert.deepEqual(f.history,[]);assert.deepEqual(f.writes(),[]);assert.deepEqual(f.calls,[])
  }
})

test('四层布局只执行一次布线保存、串行重开制造、关窗后独立核验',async t=>{
  const f=await fixture(t),[r,duplicate]=await Promise.all([f.meter.capture(f.run),f.run()])
  assert(r.ok,JSON.stringify(r.ok?'':r.issues));assert(!duplicate.ok)
  assert.deepEqual(f.history,['open:s3','close:s3','open:s4','close:s4']);assert.deepEqual(f.calls,['gerber','bom','pickplace'])
  assert.equal(f.writes().filter(w=>w==='save').length,1)
  assert.equal(r.value.routed.reading.sessionId,'s3');assert.equal(r.value.fabrication.reopened.sessionId,'s4')
  assert.deepEqual(r.value.fabrication.layers,r.value.routed.plan.copper.map(p=>p.layerId))
  assert.equal(r.value.fabrication.report.powerPlanes,undefined)
  const reopened=f.get('stack-route-reopened')
  assert.deepEqual(reopened.reading,r.value.fabrication.reopened);assert.deepEqual(reopened.raw,f.get('stack-route-verified').raw)
  assert.deepEqual(f.get('stack-finish-pass').fabrication,r.value.fabrication)
  const stats=f.meter.report()
  assert(stats)
  assert.deepEqual(stats.rows.map(row=>row.stage),['import','place','save','reopen','route','pour','export'])
  assert(stats.rows.every(row=>row.sourceReads>0&&row.invalidations===0))
  assert(!Object.hasOwn(f.get('stack-finish-pass'),'readStats'))
  assert(!(await f.run()).ok);assert(!existsSync(f.file('stack-finish-stopped')));assert.equal(f.history.length,4)
})
