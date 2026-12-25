import assert from 'node:assert/strict'
import test from 'node:test'
import {captureStack,readFactory,type StackSession} from '../scripts/pcb-stack-probe.ts'
import * as probe from '../scripts/pcb-stack-probe.ts'
import {verifyStackReadings} from '../src/agents/research/pcb-stack-evidence.ts'
import type {StackInput} from '../src/agents/research/pcb-stack.ts'

const input:StackInput={profile:'JLC04161H-7628',ground:'GND',roles:[{kind:'signal',reference:2},{kind:'ground'},
  {kind:'ground'},{kind:'signal',reference:3}],rules:{via:'through',finish:'ENIG',signalMil:10,powerMil:10,
    groundMil:10,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:15,viaDiameterMil:30}}

// The fake editor builds its SDK readback from its own stored source, never the host's preview.
function document(ids:number[]){
  const id=(layerId:number)=>JSON.stringify(['LAYER_PHYS',layerId])
  const layers=ids.map((layerId,i)=>JSON.stringify({type:'LAYER_PHYS',ticket:10+i,id:id(layerId)})+'||'+
    JSON.stringify({material:layerId>360?'FR4':null,thickness:layerId>360?7:1.378,permittivity:layerId>360?4.5:0,
      lossTangent:0,isKeepIsland:true,zIndex:1000+i})+'|')
  return ['{"type":"DOCHEAD"}||{"docType":"PCB","client":"private","uuid":"board","updateTime":1,"version":"1"}|',...layers,''].join('\r\n')
}

function setup(fault='',modify?:(snapshot:string)=>string,n=4){
  const events:string[]=[],files=new Map<string,unknown>()
  const inner=Array.from({length:n-2},(_,i)=>15+i)
  const ids=[1,361,...inner.flatMap((id,i)=>[id,362+i]),2]
  const other:Record<number,string>={3:'TOP_SILK',7:'TOP_PASTE_MASK',5:'TOP_SOLDER_MASK',6:'BOT_SOLDER_MASK',8:'BOT_PASTE_MASK',4:'BOT_SILK'}
  if(n>4){ids.unshift(3,7,5);ids.push(6,8,4)}
  const initial=(layers:number[])=>fault==='ticket'?document(layers).replace('"DOCHEAD"','"DOCHEAD","ticket":1'):document(layers)
  let round=0,name='',project='',active='',count=2,source=initial([1,361,2]),reads=0,call=0
  const sdkCalls:number[]=[],sourceCalls:number[]=[]
  const board={schematic:{uuid:'schematic',page:[{uuid:'page'}]},pcb:{uuid:'board'}}
  const eda={...Object.fromEntries(['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad',
    'String','Object','Image','Dimension','Attribute'].map(k=>['pcb_Primitive'+k,{getAll:()=>fault===k?[{}]:[]} ])),
    sys_Environment:{getUserInfo:()=>({ok:true})},dmt_Project:{getReadyState:()=>project?'ready':'notLoaded',
      getCurrentProjectInfo:()=>project?{uuid:project,name}:null,waitForReady:()=>true,
      openProject:(id:string)=>{project=id;if(round===2||round===3&&fault==='rollback')source=initial(ids);return true}},
    dmt_Board:{getAllBoardsInfo:()=>[round===2&&fault==='board'?{...board,pcb:{uuid:'other'}}:board]},
    dmt_EditorControl:{openDocument:(u:string)=>{active=u},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:active,parentProjectUuid:project})},
    pcb_Document:{save:()=>{events.push('save'+round);return !(fault==='save'&&round===2)}},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>count,setTheNumberOfCopperLayers:(n:number)=>{events.push('layers');count=n;return true},
      getAllLayers:()=>(count===2?[1,2]:[1,...inner,2]).map(id=>({id,type:'SIGNAL',layerStatus:1})),
      getStackup:()=>{
        sdkCalls.push(call)
        const layers=source.split('\r\n').filter(l=>l.includes('LAYER_PHYS')).map(l=>{
          const [h,body]=l.slice(0,-1).split('||'),layerId=JSON.parse(JSON.parse(h).id)[1]
          return {...JSON.parse(body),layerId,kind:other[layerId]?'other':layerId>360?'dielectric':'copper',
            layerType:other[layerId]??(layerId===1?'TOP':layerId===2?'BOTTOM':layerId>360?'SUBSTRATE':'SIGNAL')}
        })
        if(round===2&&fault==='conflict'||round===3&&fault==='drift')layers[1].permittivity=9
        return {unit:'mil',layers,totalThickness:layers.reduce((n,r)=>n+r.thickness,0)}
      }},
    sys_FileManager:{getDocumentSource:()=>{
      sourceCalls.push(call)
      if(round===2&&modify&&reads===0)source=source.replace('private','0123456789abcdef')+'{"type":"CANVAS","ticket":30}||{"grid":10}|\r\n'
      if(round===2&&reads===0&&fault.startsWith('ticket:'))source+='{"type":"CANVAS","ticket":'+fault.slice(7)+'}||{}|\r\n'
      if(round===2&&++reads>1){
        if(modify&&reads===2)source=modify(source.replace('0123456789abcdef','abcdef0123456789')
          .replace('"updateTime":1,"version":"1"','"updateTime":2,"version":"2"'))
        if(fault==='source')return source.replace('private','changed')
        if(fault==='identity')project='unrelated'
      }
      if(fault==='header')return source.replace('board','other')
      if(fault==='type')return source.replace('"PCB"','"SCH_PAGE"')
      if(fault==='second')return source+source.split('\r\n')[0].replace('"DOCHEAD"','"DOCHEAD","ticket":1')
      if(fault==='duplicate')return source.replace('"uuid"','"uuid":"wrong","uuid"')
      if(fault==='truncated')return source.replace(',"version":"1"','')
      if(fault==='row')return source.replace(',"ticket":10','')
      return source
    },setDocumentSource:(s:string)=>{
      events.push('write');assert(files.has('intent-physical'));assert(s.startsWith(source.split('\r\n')[0]+'\r\n'))
      if(fault==='uncertain')throw Error('connection lost')
      if(fault==='rejected')return false
      if(fault!=='ignored')source=s
      return true
    }}}
  const io:StackSession={list:async()=>[{sessionId:'user',status:'alive'}],open:async()=>{
    project='';active='';events.push('open'+(++round));return fault==='reuse'?'user':'s'+round},
    create:async(_,n)=>{name=n;project='fresh';return {projectId:project,reused:fault==='existing'}},settle:async()=>{},
    invoke:async(_,code)=>{call++;return Function('eda',`return (async()=>{${code}})()`)(eda)},
    close:async id=>{events.push('close'+round);return {status:fault==='close'?'failed':'closed',sessionId:id}}}
  const run=(config=input,advance=false)=>captureStack(config,io,(key,data)=>{assert(!files.has(key));files.set(key,structuredClone(data))},advance)
  const twice=new Map<string,unknown>(),record=(m:Map<string,unknown>)=>(key:string,data:unknown)=>{assert(!m.has(key));m.set(key,structuredClone(data))}
  const blank=(config:StackInput)=>probe.captureBlank(config,io,record(files),record(twice))
  return {events,files,run,sdkCalls,sourceCalls,source:()=>source,blank,twice}
}

function config(n:6|8):StackInput{
  return {...input,profile:n===6?'JLC06161H-3313':'JLC08161H-7628',roles:[input.roles[0],
    ...Array.from({length:n-2},()=>({kind:'ground' as const})),{kind:'signal',reference:n-1}]}
}

test('六八层试片只设层数并保存一次，关闭后新会话双读，每次对应真实物理表及同刻 SDK，不写物理层',async()=>{
  for(const n of [6,8] as const){
    const f=setup('',s=>s,n)
    await f.blank(config(n))
    assert.deepEqual(f.events,['open1','layers','save1','close1','open2','close2'])
    assert.deepEqual(f.files.get('intent-layers'),{projectId:'fresh',pcbUuid:'board',sessionId:'s1',count:n})
    assert.deepEqual(f.sdkCalls,f.sourceCalls);assert.equal(f.sdkCalls.length,3)
    assert.deepEqual([...f.twice.keys()],['intent','first','second','closed'])
    const second=f.twice.get('second') as {sessionId:string,source:string,phys:string[]}
    assert.equal(second.sessionId,'s2');assert.equal(second.source,f.source());assert.equal(second.phys.length,2*n+5)
    assert(!f.files.has('intent-physical')&&!f.files.has('saved'))
  }
})

test('层数与工艺冲突、旧物理写入、重开错误、读取漂移或关窗失败均不继续',async()=>{
  const six=config(6),bad=setup('',undefined,6)
  await assert.rejects(bad.blank({...six,roles:config(8).roles}));await assert.rejects(bad.run(six))
  assert.deepEqual(bad.events,[])
  for(const fault of ['close','board','Pad','conflict','identity','body','count']){
    const f=setup(fault,fault==='body'?s=>s.replace('"grid":10','"grid":11'):undefined,fault==='count'?8:6)
    await assert.rejects(f.blank(six),Error,fault)
    assert(f.files.has('stopped')&&!f.events.includes('write')&&!f.events.includes('open3'))
    if(fault==='close'||fault==='count')assert(!f.events.includes('open2'))
  }
})

test('对照试片仅改已审核的物理层票号，接续整份文档最高票号，原始头、层号、数据与其余正文一致',async()=>{
  const control=setup('',s=>s),trial=setup('',s=>s)
  await control.run()
  const {target,saved,reopened}=await trial.run(input,true)
  assert(verifyStackReadings(input,target,saved,reopened).ok)
  const expected=control.source().split('\r\n'),actual=trial.source().split('\r\n')
  for(let i=2;i<=6;i++)expected[i]=expected[i].replace(`"ticket":${9+i}`,`"ticket":${29+i}`)
  assert.deepEqual(actual,expected)
  const intent=trial.files.get('intent-physical') as {advanceTickets:boolean,changes:{after:string}[]}
  assert.equal(intent.advanceTickets,true)
  assert.deepEqual(intent.changes.map(c=>c.after),actual.slice(2,7))
})

test('控制试验拒绝重复、不安全或溢出的票号，拒绝旧工程、非空板和重开回退',async()=>{
  for(const fault of ['ticket:10','ticket:-1','ticket:0.5','ticket:9007199254740990','ticket:22,"ticket":23','existing','Via']){
    const {run,events}=setup(fault)
    await assert.rejects(run(input,true),fault)
    assert(!events.includes('write')&&!events.includes('save2'))
  }
  const {run,events}=setup('rollback'),{target,saved,reopened}=await run(input,true)
  const result=verifyStackReadings(input,target,saved,reopened)
  assert(!result.ok&&result.issues[0].path.startsWith('/reopened/'))
  assert.equal(events.filter(e=>e==='write').length,1)
})

test('仓内文件和非法配置在创建任何窗口前拦截',async()=>{
  assert.throws(()=>readFactory(import.meta.filename,import.meta.dirname))
  for(const bad of [{...input,projectId:'existing'},{...input,profile:'JLC06161H-3313' as const}]){
    const {events,run}=setup();await assert.rejects(run(bad));assert.deepEqual(events,[])
  }
})

test('旧窗口、复用工程、非空板、重开错板、源文件漂移和同次叠层冲突均不得写入物理层',async()=>{
  for(const fault of ['reuse','existing','Pad','board','header','source','identity','conflict','close']){
    const {run,events,files}=setup(fault)
    await assert.rejects(run(),fault)
    assert(!events.includes('write')&&files.has('stopped'),fault)
    if(['reuse','existing','Pad'].includes(fault))assert(!events.includes('layers'))
    if(['reuse','existing','identity'].includes(fault))assert(!events.includes(fault==='identity'?'close2':'close1'))
    if(fault==='close')assert(!events.includes('open2'))
  }
})

test('物理写入中断和保存失败均不重放，也不开启第三个窗口',async()=>{
  for(const fault of ['uncertain','save']){
    const {run,events,files}=setup(fault);await assert.rejects(run())
    assert.equal(events.filter(e=>e==='write').length,1)
    assert(events.includes('close2')&&!events.includes('open3')&&files.has('stopped')&&!files.has('saved'))
  }
})

test('写前原文漂移和编辑器明确拒绝写入分别留证，失败后不再保存',async()=>{
  for(const fault of ['source','rejected']){
    const {run,events,files}=setup(fault);await assert.rejects(run())
    const called=fault==='rejected'
    assert.equal(events.includes('write'),called)
    assert.deepEqual(files.get('physical-set'),{called,changed:false})
    assert.deepEqual(files.get('stopped'),{stage:called?'physical/rejected':'physical/source-changed',cleanupPending:false})
    assert(!events.includes('save2'))
  }
})

test('4.1 同次会话只刷新 client、时间和版本，按最新文档头写入，保留正文及换行',async()=>{
  const {run,events,files}=setup('',s=>s),{target,saved,reopened}=await run()
  assert(verifyStackReadings(input,target,saved,reopened).ok)
  assert.equal(events.filter(e=>e==='write').length,1)
  assert.deepEqual(files.get('physical-set'),{called:true,changed:true,headerRefreshed:true})
  assert(!JSON.stringify([...files]).includes('abcdef'))
})

test('换头时发现错板、重复字段、时间倒退、版本异常、物理行或正文漂移，写前拒绝',async()=>{
  for(const [before,after] of [['board','other'],['PCB','SCH_PAGE'],['"DOCHEAD"','"DOCHEAD","ticket":1'],
    ['"uuid"','"uuid":"other","uuid"'],['"version":"2"','"version":"1"'],['abcdef0123456789','wrong'],
    ['"updateTime":2,"version":"2"','"updateTime":0,"version":"0"'],['"grid":10','"grid":11'],
    ['"thickness":7','"thickness":8'],['\r\n','\n'],['"client"','"extra":true,"client"']]){
    const {run,events,files}=setup('',s=>s.replace(before,after))
    await assert.rejects(run(),before)
    assert.deepEqual(files.get('physical-set'),{called:false,changed:false},before)
    assert(!events.includes('write')&&!events.includes('save2'),before)
  }
})

test('允许实测无 ticket 首行和既有带 ticket 首行，拒绝重复、错板、缺字段及后续行漏 ticket，标明阶段',async()=>{
  await setup('ticket').run()
  for(const fault of ['header','type','duplicate','truncated','second','row']){
    const {run,events,files}=setup(fault);await assert.rejects(run(),fault)
    const stage=['second','row'].includes(fault)?'layers/records':'layers/dochead'
    assert.deepEqual(files.get('stopped'),{stage,cleanupPending:false},fault)
    assert(events.includes('close1')&&!events.includes('open2')&&!events.includes('write'))
  }
})

test('编辑器忽略修改或重开参数漂移时，两份实测原始回执都保留，禁止以预览填补',async()=>{
  for(const fault of ['ignored','drift']){
    const {run,files}=setup(fault),{target,saved,reopened}=await run()
    assert(files.has('saved')&&files.has('reopened')&&!verifyStackReadings(input,target,saved,reopened).ok)
  }
})

test('模拟 4.1 首次物理层滞后，三次串行会话均已关闭，保存和重开的源行及叠层各来自同次调用',async()=>{
  const {run,events,files,sdkCalls,sourceCalls}=setup(),{target,saved,reopened}=await run()
  assert.deepEqual(events,['open1','layers','save1','close1','open2','write','save2','close2','open3','close3'])
  assert.equal(saved.sessionId,'s2');assert.equal(reopened.sessionId,'s3')
  const result=verifyStackReadings(input,target,saved,reopened)
  assert.equal(saved.phys.length,7);assert(result.ok)
  const replay=verifyStackReadings(input,target,files.get('saved') as typeof saved,files.get('reopened') as typeof reopened)
  assert(replay.ok);assert.equal(replay.value.receiptSha256,result.value.receiptSha256)
  assert(sdkCalls.length>=3&&sdkCalls.slice(-2).every(call=>sourceCalls.includes(call)))
  assert(!JSON.stringify([...files]).includes('private'))
})
