import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {registerHooks} from 'node:module'
import test,{type TestContext} from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import type {DrawSession} from '../src/agents/research/draw.ts'

// Ensure even the real project creator cannot talk to a desktop client in these tests.
const target=new URL('../src/lceda/cli.ts',import.meta.url).href
const hook=registerHooks({load(url,context,next){
  if(url!==target)return next(url,context)
  return {shortCircuit:true,format:'module',source:`
    export class CliError extends Error {}
    export const runCli=()=>{throw Error('禁止启动客户端')},listSessions=runCli,openProject=runCli,locateCli=runCli;
    export async function invoke(id,code,opts){
      if(!code.includes('dmt_Project.createProject(')||opts.retries!==0)throw Error('创建工程禁止自动重试');
      return {ok:true,value:{projectId:'project',reused:false,state:'ready'}};
    }`}
}})
const {ensureProject}=await import('../src/lceda/workflow.ts')
hook.deregister()

test('独立工程创建调用不因超时自动重放',async()=>{
  assert.equal((await ensureProject('test','test')).projectId,'project')
})

const provider={id:'offline',complete:async()=>{throw Error('禁止请求模型')}}
function fixture(t:TestContext,fault=''){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'research-draw-')),output=join(root,'eda')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const identity={mpn:'FIX',manufacturer:'Demo',package:'P'},pins=[{number:'1',name:'A'}]
  const c:Candidate={id:'K1',identity,source:'system',query:'FIX',purpose:'接口',
    pins:[{number:'1',label:'A',role:'A',policy:'connect',evidenceIds:['e']}]}
  const parts=['J1','J2'].map(ref=>({ref,spec:'K1',pins:{1:'A'}}))
  const result=compileProposal({parts},{candidates:[c],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(result.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C123',libraryUuid:'lib',deviceUuid:'dev',
    symbolUuid:'sym',footprintUuid:'fp',pads:1,pins}]))
  const verified={compiled:result.value,library},log:string[]=[]
  const frame={minX:0,minY:0,maxX:1170,maxY:825},box={minX:200,minY:200,maxX:300,maxY:300}
  const paths=[{primitiveId:'wire',line:[200,250,300,250],net:'A'}]
  const link=(uuid:string)=>({uuid,libraryUuid:'lib'})
  const shortIds={libraryUuid:'lib',deviceUuid:'1'.repeat(16),symbolUuid:'2'.repeat(16),footprintUuid:'3'.repeat(16)}
  const alias=fault.startsWith('alias')
  if(alias)for(const d of library.values())Object.assign(d,{deviceUuid:'a'.repeat(32),symbolUuid:'b'.repeat(32),footprintUuid:'c'.repeat(32)})
  let round=0,project='',page='',alive='',placed=false,wired=false
  const fail=(when:string)=>round===2&&fault===when
  const eda={
    sys_Environment:{getUserInfo:()=>({uuid:'private-account'})},
    dmt_Project:{getReadyState:()=>project?'ready':'notLoaded',getCurrentProjectInfo:()=>project?{uuid:project}:null,
      openProject:(id:string)=>{log.push('reopen');project=id;return true},waitForReady:()=>true},
    dmt_Board:{getAllBoardsInfo:()=>[{name:'Board',pcb:{uuid:'pcb'},schematic:{uuid:'sch',name:'S',
      page:[{name:'P1',uuid:fail('page')?'foreign':'page'},...(fail('added')?[{name:'P2',uuid:'extra'}]:[])]}}]},
    dmt_EditorControl:{openDocument:(id:string)=>{page=id;log.push('activate:'+id);return true},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:page,parentProjectUuid:project})},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true}),save:()=>{log.push('save');return fault!=='unsaved'}},
    sch_PrimitiveComponent:{getAll:(kind:string)=>kind==='sheet'?[{primitiveId:'frame'}]:placed||fault==='occupied'?
      parts.map(({ref})=>({primitiveId:fail('alias-id')?'changed'+ref:ref,designator:ref,component:link(alias?shortIds.deviceUuid:'dev'),
        symbol:link(fail('symbol')?'wrong':fail('alias-symbol')?'4'.repeat(16):alias?shortIds.symbolUuid:'sym'),
        footprint:link(alias?shortIds.footprintUuid:'fp'),manufacturer:'Demo',manufacturerId:'FIX',supplier:'LCSC',supplierId:'C123'})):[],
      getAllPinsByPrimitiveId:()=>[{pinNumber:'1',pinName:'A'}]},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?(fail('frame')?{...frame,maxX:1200}:frame):box},
    sch_PrimitiveWire:{getAll:()=>wired?(fail('wire')?[{...paths[0],line:[201,250,300,250]}]:paths):[]},
    sch_PrimitiveAttribute:{getAll:()=>fail('label')?[]:[{primitiveId:'a',parentPrimitiveId:'wire',valueVisible:true,value:'A'}]},
    sch_ManufactureData:{getNetlistFile:()=>({text:()=>`PROTEL NETLIST 2.0\n(\nA\nJ1-1\nJ2-1\n)\n${fail('extra')?'(\nEXTRA\nJ9-1\n)':''}`})},
    sch_Drc:{check:(...args:unknown[])=>{assert.deepEqual(args,[true,false,true]);log.push('erc');
      return fail('warn')?[{type:'warn'}]:fail('erc')?false:fault==='error'?[{type:'error'}]:[]}}
  }
  const io:DrawSession={
    list:async()=>[{sessionId:'user',status:'alive'},...(alive?[{sessionId:alive,status:'alive'}]:[])],
    open:async()=>{round++;log.push('open');project=fault==='foreign'?'other':'';page='';return alive=fault==='old'?'user':fail('reused')?'s1':`s${round}`},
    invoke:async(id,code)=>{assert.equal(id,alive);return new Function('eda','return (async()=>{'+code+'})()')(eda)},
    close:async id=>{log.push('close:'+id);if(fault!=='unclean')alive='';return {status:'closed',sessionId:fail('close')?'user':id}},
    create:async()=>{log.push('create');if(fault==='timeout')throw Error('timeout');project='project';return {projectId:project,reused:false}},
    call:async(tool,input,ctx)=>{
      log.push(tool)
      if(tool==='eda_inspect')return {ok:true,data:{frame}}
      if(tool==='eda_place'){
        placed=true
        if(fault==='switch')project='other'
        if(fault==='tab')page='other'
        return {ok:true,data:{componentId:input.designator,designator:input.designator,placement:{x:input.x,y:input.y},
          lcsc:input.lcsc,deviceName:input.selectedName,frozen:input.frozen,instance:fault==='alias-no-receipt'?undefined:alias?shortIds:input.frozen,
          pins:[{...pins[0],at:[input.x,input.y]}]}}
      }
      if(tool==='eda_wiring'){
        wired=true
        const {eda}=ctx.session.state.design as {eda:{intent:object}}
        eda.intent={nets:input.nets,sheet:{area:input.sheet,partCount:2,expectedLabels:['A'],expectedRoutes:['["A",[200,250],[300,250]]']}}
        return {ok:true,data:{sheetVerified:true,wiringVerified:true}}
      }
      assert.equal(tool,'eda_review')
      return {ok:true,data:{scope:'sch',verdict:'pass',mustFix:[],blocked:[],schematic:{components:2,erc:{errors:0},singlePinNets:[]}}}
    }
  }
  return {root,output,log,verified,run:async(dir=output)=>{
    const {drawVerified}=await import('../src/agents/research/draw.ts')
    return drawVerified('test',verified,provider,dir,io)
  }}
}

test('仓内目录、已存在目录和损坏的锁定方案在开启会话之前拒绝',async t=>{
  const f=fixture(t)
  for(const dir of [resolve(import.meta.dirname,'../draw-rejected'),f.root])assert(!(await f.run(dir)).ok)
  f.verified.library.clear()
  assert(!(await f.run()).ok)
  assert.deepEqual(f.log,[])
})

test('未执行创建、创建超时和工程写入后复核失败能分别报告',async t=>{
  for(const [fault,expected] of [['old',false],['timeout','unknown'],['unsaved',true],['warn',true]] as const){
    const f=fixture(t,fault),r=await f.run()
    assert(!r.ok)
    assert.equal(r.projectWritten,expected,fault)
    assert(f.log.filter(action=>action==='create').length<=1)
  }
})

test('只有同一次创建绑定的工程内编号才能对应原始系统库，重开后核验图元及三个关联',async t=>{
  for(const fault of ['alias-id','alias-symbol','alias-no-receipt','alias']){
    const f=fixture(t,fault),r=await f.run()
    assert.equal(r.ok,fault==='alias',fault)
    if(r.ok){
      assert.equal(r.value.saved.parts[0].frozen.deviceUuid,'a'.repeat(32))
      assert.deepEqual(r.value.saved.parts,r.value.reopened.parts)
    }
  }
})

test('拒绝接管已有窗口，切换工程或图页后不再写入或销毁被接管的窗口',async t=>{
  for(const fault of ['old','foreign','switch','tab']){
    const f=fixture(t,fault),r=await f.run()
    assert(!r.ok,fault)
    assert(!f.log.some(x=>x.startsWith('close:')))
    assert.equal(f.log.filter(x=>x==='eda_place').length,['switch','tab'].includes(fault)?1:0)
  }
})

test('保存或 ERC 失败时只关闭首个会话，未证实关窗不得开启下个会话',async t=>{
  for(const fault of ['unclean','unsaved','error','occupied']){
    const f=fixture(t,fault),r=await f.run()
    assert(!r.ok,fault)
    if(fault==='unclean')assert.equal(r.issues[0].code,'CLEANUP_PENDING')
    if(fault==='occupied')assert(!f.log.includes('eda_place'))
    assert.equal(f.log.filter(x=>x==='open').length,1)
    assert(f.log.includes('close:s1'))
    assert(!existsSync(join(f.output,'pass.json')))
  }
})

test('重开复用会话或关闭回执指向别的会话时不能交付',async t=>{
  for(const fault of ['reused','close']){
    const f=fixture(t,fault),r=await f.run()
    assert(!r.ok,fault)
    assert.equal(r.issues[0].code,'CLEANUP_PENDING')
    assert.equal(f.log.filter(x=>x==='close:s1').length,1)
    assert.equal(f.log.includes('reopen'),fault==='close')
    assert(!existsSync(join(f.output,'pass.json')))
  }
})

test('重开后错页、多页、错件、图框变化、支线或可见网标损坏、额外网络、ERC 警告或缺失均不通过',async t=>{
  for(const fault of ['page','added','symbol','frame','wire','label','extra','warn','erc']){
    const f=fixture(t,fault),r=await f.run()
    assert(!r.ok,fault)
    assert(!f.log.includes('activate:foreign'))
    if(fault==='added')assert.equal(f.log.filter(x=>x==='activate:page').length,1)
    assert(f.log.includes('close:s2'),fault)
    assert(!existsSync(join(f.output,'pass.json')))
  }
})

test('保存、关闭、重开原图页并再次验收，原始回执只写入指定新目录',async t=>{
  const f=fixture(t),r=await f.run()
  assert(r.ok,JSON.stringify(r))
  const {saved,reopened}=r.value
  assert.deepEqual({...saved,sessionId:'s2'},reopened)
  assert.deepEqual(saved.erc,{errors:0,warnings:0})
  assert.equal(saved.sessionId,'s1')
  assert.deepEqual(f.log,['open','create','activate:page','eda_inspect','eda_place','eda_place','eda_wiring',
    'eda_review','save','erc','close:s1','open','reopen','activate:page','erc','close:s2'])
  assert.deepEqual(JSON.parse(readFileSync(join(f.output,'reopened.json'),'utf8')),reopened)
  assert(existsSync(join(f.output,'pass.json')))
  assert.doesNotMatch(JSON.stringify(r),/private-account/)
})
