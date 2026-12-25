import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import type {LibrarySession} from '../src/agents/research/library-session.ts'
import {verifyStackReadings} from '../src/agents/research/pcb-stack-evidence.ts'
import type {StackInput} from '../src/agents/research/pcb-stack.ts'
import {captureCopy} from '../scripts/pcb-stack-import.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

const input:StackInput={profile:'JLC04161H-7628',roles:[{kind:'signal',reference:2},{kind:'ground'},
  {kind:'ground'},{kind:'signal',reference:3}],ground:'GND',rules:{via:'through',finish:'ENIG',signalMil:10,
  powerMil:10,groundMil:10,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:15,viaDiameterMil:30}}

function fixture(fault='',n:4|6|8=4){
  const fixture=seedFixture(n).seed,config=n===4?input:fixture.input
  const original='a'.repeat(32),projectId='b'.repeat(32),pcbUuid='c'.repeat(16),teamUuid='test-team'
  const sourceName='stack-probe-12345678-ab1',bytes=Buffer.from('approved test coupon')
  const sha256=createHash('sha256').update(bytes).digest('hex'),files=new Map<string,unknown>(),events:string[]=[]
  let project='',active='',round=0,name=''
  function layers(){
    const drift=fault==='initial'||fault==='reopen'&&round===2
    if(n!==4){
      const rows=structuredClone(fixture.saved.stack.stackup.layers)
      if(drift)rows.at(-2)!.permittivity+=0.1
      return rows
    }
    return [1,361,15,362,16,363,2].map((id,i)=>({layerId:id,zIndex:1000+i,kind:i%2?'dielectric':'copper',
      layerType:i%2?'SUBSTRATE':id===1?'TOP':id===2?'BOTTOM':'SIGNAL',
      thickness:[1.378,drift?59.449:8.283,0.598,41.929,0.598,8.283,1.378][i],material:i%2?i===3?'Core':'PP 7628':null,
      permittivity:i%2?i===3?4.6:4.4:0,lossTangent:0,isKeepIsland:true}))
  }
  const info=()=>({uuid:projectId,teamUuid,friendlyName:name})
  const eda={...Object.fromEntries(['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad',
    'String','Object','Image','Dimension','Attribute'].map(k=>['pcb_Primitive'+k,{getAll:()=>fault===k?[{}]:[]} ])),
    sys_Environment:{getUserInfo:()=>({ok:true})},dmt_Project:{getReadyState:()=>project?'ready':'notLoaded',
      getCurrentProjectInfo:()=>project?{...info(),uuid:project}:null,getProjectInfo:(id:string)=>id===original?
        {uuid:original,friendlyName:fault==='source'?'private':sourceName,teamUuid}:info(),
      openProject:(id:string)=>{assert.equal(id,projectId);project=id;events.push('load');return true},waitForReady:()=>true},
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:'d'.repeat(16),page:[{uuid:'e'.repeat(16)}]},
      pcb:{uuid:round===2&&fault==='board'?'f'.repeat(16):pcbUuid}}]},
    dmt_EditorControl:{openDocument:(id:string)=>{active=id},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:active,parentProjectUuid:project})},
    sch_PrimitiveComponent:{getAll:()=>[]},sch_PrimitiveWire:{getAll:()=>fault==='wire'?[{}]:[]},
    pcb_Document:{save:()=>{assert(project===projectId&&active===pcbUuid&&files.has('intent-save'));events.push('save');return fault!=='save'}},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>n,getAllLayers:()=>fixture.saved.stack.layers,
      getStackup:()=>({unit:'mil',layers:layers(),totalThickness:layers().reduce((n,r)=>n+r.thickness,0)})},
    sys_FileManager:{getDocumentSource:()=>[`{"type":"DOCHEAD"}||{"docType":"PCB","client":"test","uuid":"${pcbUuid}","updateTime":1,"version":"1"}|`,
      ...(fault==='change'&&files.has('intent-save')?['{"type":"CANVAS","ticket":80}||{"grid":10}|']:[]),
      ...layers().map(({layerId,layerType,kind,...p},i)=>JSON.stringify({type:'LAYER_PHYS',ticket:i+1,id:JSON.stringify(['LAYER_PHYS',layerId])})+
        '||'+JSON.stringify(p)+'|'),''].join('\n'),
      importProjectByProjectFile:async(file:File,type:string,options:unknown,to:Record<string,string>)=>{
        assert(files.has('intent-import')&&!project);assert.deepEqual(Buffer.from(await file.arrayBuffer()),bytes)
        assert.equal(type,'JLCEDA Pro');assert.deepEqual(options,{importOption:'ImportDocument'})
        assert.equal(to.operation,'New Project');assert.equal(to.newProjectOwnerTeamUuid,teamUuid);assert(!to.existingProjectUuid)
        name=to.newProjectName;assert.notEqual(name,sourceName);assert.equal(name,to.newProjectFriendlyName);events.push('import')
        if(fault==='uncertain')throw Error('disconnected')
        if(fault==='auto')project=projectId
        if(fault==='occupied')project=original
        if(fault==='reuse')return {...info(),uuid:original}
        if(fault==='team')return {...info(),teamUuid:'other'}
        return info()
      }}}
  const io:LibrarySession={list:async()=>[{sessionId:'user',status:'alive'}],open:async()=>{
    project='';events.push('open');return 's'+(++round)},close:async id=>{events.push('close');return {status:fault==='close'?'failed':'closed',sessionId:id}},
    invoke:async(_,code)=>{
      if(fault==='switch'&&code.includes('pcb_Document.save'))active='another-board'
      return Function('eda',`return (async()=>{${code}})()`)(eda)
    }}
  const run=()=>captureCopy({input:config,bytes,sha256:fault==='digest'?'0'.repeat(64):sha256,original,sourceName,
    prior:fault==='prior'?['s1']:[],board:{pcbUuid:fault==='pcb'?'7'.repeat(16):pcbUuid,schematicUuid:'d'.repeat(16),pageUuid:'e'.repeat(16)}},io,
    (k,v)=>{assert(!files.has(k));files.set(k,v)},async()=>{})
  return {run,events,files}
}

test('六八层导入前拒绝旧会话，保存前拒绝换板或介质漂移，重开再次独立核对',async()=>{
  for(const n of [6,8] as const){
    const good=fixture('',n),{input,target,saved,reopened}=await good.run()
    assert(verifyStackReadings(input,target,saved,reopened).ok)
    assert.deepEqual(good.events,['open','import','load','save','close','open','load','close'])
    for(const fault of ['initial','prior','pcb']){
      const bad=fixture(fault,n);await assert.rejects(bad.run(),Error,fault)
      assert(!bad.events.includes('save'));if(fault==='prior')assert.deepEqual(bad.events,['open'])
    }
    const drift=await fixture('reopen',n).run()
    assert(!verifyStackReadings(input,target,drift.saved,drift.reopened).ok)
  }
})

test('副本只能从核对过的来源导入一次，出错不重试，不保存不可信的工程',async()=>{
  for(const fault of ['digest','source','uncertain','reuse','team','wire','Via','initial','change']){
    const {run,events}=fixture(fault);await assert.rejects(run(),fault)
    assert.equal(events.filter(e=>e==='import').length,['digest','source'].includes(fault)?0:1,fault)
    assert(!events.includes('save'));assert.equal(events.filter(e=>e==='open').length,fault==='digest'?0:1)
    if(fault!=='digest')assert.equal(events.at(-1),'close')
  }
})

test('已切回原工程或保存前切换 PCB 时不得写入，无法核实原窗口时不得关闭',async()=>{
  for(const fault of ['switch','occupied']){
    const {run,events,files}=fixture(fault)
    await assert.rejects(run())
    assert(!events.includes('save')&&!events.includes('close'))
    assert.equal((files.get('stopped') as {cleanupPending:boolean}).cleanupPending,true)
  }
})

test('保存回执失败时只关闭已绑定的副本，不重放写入或继续开窗',async()=>{
  const {run,events,files}=fixture('save')
  await assert.rejects(run())
  assert.deepEqual(events,['open','import','load','save','close'])
  assert(files.has('intent-save')&&!files.has('saved'))
})

test('仅保存新工程，先关闭再重开，拒绝跨板、清理失败和层厚回退',async()=>{
  for(const fault of ['','auto','board','close','reopen']){
    const {run,events,files}=fixture(fault)
    if(fault==='close'||fault==='board')await assert.rejects(run())
    else {
      const {target,saved,reopened}=await run()
      assert.equal(verifyStackReadings(input,target,saved,reopened).ok,fault!=='reopen')
      assert(files.has('closed-saved')&&files.has('closed-reopened'))
    }
    assert.deepEqual(events.filter(e=>e!=='load'),['open','import','save','close',...(fault==='close'?[]:['open','close'])])
  }
})
