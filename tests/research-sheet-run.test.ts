import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {DrawSession} from '../src/agents/research/draw.ts'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import type {SheetIO} from '../src/agents/research/sheet-draw.ts'
import {runSheets,type SavedSheets} from '../src/agents/research/sheet-run.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

function fixture(copy?:ReturnType<typeof seedFixture>){
  const pins=[{number:'1',name:'A'},{number:'2',name:'B'}],identity={mpn:'TEST',manufacturer:'Example',package:'P'}
  const candidate:Candidate={id:'K1',identity,source:'system',query:'TEST',purpose:'接口',pins:pins.map(({number,name})=>({
    number,label:name,role:'passive',policy:number==='1'?'connect':'must-open',evidenceIds:['e']}))}
  const parts=['J1','J2'].map(ref=>({ref,spec:candidate.id,pins:{1:'BUS',2:'NC'}}))
  const compiled=compileProposal({parts},{candidates:[candidate],check:()=>({ok:true,value:true,warnings:[]})})
  assert(compiled.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',libraryUuid:'lib',deviceUuid:'d',symbolUuid:'s',footprintUuid:'f',pins,pads:2}]))
  const input={design:{compiled:compiled.value,library},modules:parts.map(({ref})=>({id:ref,refs:[ref]})),separate:true}
  const first={projectId:'p',sessionId:'new',schematicUuid:'sch',schematicName:'S',pageUuid:'a',pageName:'A',...copy?.seed.target}
  const state={project:'p',page:'a',fault:''},events:string[]=[],records=new Set<string>()
  const uid=(ref:string)=>(state.fault==='uid'||state.fault==='renumber'&&events.includes('save:b')?'changed-':'id-')+ref
  const entry=(uuid:string)=>({uuid,name:uuid.toUpperCase(),parentSchematicUuid:first.schematicUuid})
  const pages=[entry(first.pageUuid)],devices=new Map<string,{x:number,y:number,designator:string}>()
  const wires:{primitiveId:string,pageUuid:string,net:string,line:number[]}[]=[]
  const local=()=>wires.filter(w=>w.pageUuid===state.page),link=(uuid:string)=>({libraryUuid:'lib',uuid})
  const marked=new Set<string>()
  const positions=()=>pins.map(({number,name},i)=>{const {x,y}=devices.get(state.page)!,key=state.page+'.'+number
    return {x:x-30,y:y+10-i*20,pinId:number,pinNumber:number,pinName:name,side:'left',length:10,
      noConnected:state.fault!=='ncLost'&&marked.has(key),toAsync:()=>({setState_NoConnected:assert.ok,
        done:()=>{events.push('mark:'+key);marked.add(key)}})}})
  const eda={...copy?.extra,
    sys_Environment:{getUserInfo:()=>({ok:true})},
    dmt_Project:{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,getProjectInfo:()=>copy?.owner,waitForReady:()=>true,
      getReadyState:()=>state.project?'ready':'notLoaded',openProject:(id:string)=>{state.project=id;return true}},
    dmt_Board:{getAllBoardsInfo:()=>[{name:'Board1',pcb:{uuid:state.fault==='pcb'?'replaced':first.pcbUuid??'pcb'},schematic:{uuid:first.schematicUuid,name:'S',page:pages}}]},
    dmt_Schematic:{createSchematicPage:()=>{events.push('create');pages.push(entry('b'));return 'b'},getSchematicPageInfo:entry},
    dmt_EditorControl:{openDocument:(id:string)=>{events.push('activate:'+id);state.page=id},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:state.page,parentProjectUuid:state.project})},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:state.fault!=='sync'}),save:()=>{
      events.push('save:'+state.page)
      if(state.fault==='unknown')throw Error('private detail')
      if(state.fault==='switch')state.project='other'
      return state.fault!=='failed:'+state.page
    }},
    sch_PrimitiveComponent:{getAll:(kind:string)=>{
      if(kind==='sheet')return [{primitiveId:'frame'}]
      if(state.fault==='occupied'&&kind==='netport')return [{}]
      const d=devices.get(state.page)
      return d?[{...d,primitiveId:d.designator,uniqueId:uid(d.designator),manufacturer:'Example',manufacturerId:'TEST',supplier:'LCSC',supplierId:'C1',
        component:link('d'),symbol:link('s'),footprint:link('f')}]:[]
    },getAllPinsByPrimitiveId:positions},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?{minX:0,minY:0,maxX:1170,maxY:825}:{minX:200,minY:200,maxX:800,maxY:600}},
    sch_PrimitiveWire:{getAll:local},sch_PrimitiveAttribute:{getAll:()=>local().map(w=>({primitiveId:'label',value:w.net,valueVisible:true,parentPrimitiveId:w.primitiveId}))},
    sch_Drc:{check:()=>state.fault==='erc'?[{warning:true}]:[]},
    sch_Net:{getCurrentProjectAllNets:()=>[{schematicUuid:first.schematicUuid,nets:[{net:'BUS',wires:wires.map(w=>({pageUuid:w.pageUuid,id:w.primitiveId,globalNetName:w.net}))}]}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>({text:()=>type==='Protel2'?
      `PROTEL NETLIST 2.0\n(\nBUS\nJ1-1\nJ2-${state.fault==='global'?2:1}\n)`:
      JSON.stringify({projectId:first.projectId,components:Object.fromEntries(parts.map(({ref})=>[uid(ref),{
        props:{'Unique ID':uid(ref),Designator:ref},pinInfoMap:{1:{...pins[0],net:'BUS'},2:{...pins[1],net:''}}}]))})})}
  }
  const io:SheetIO={read:async code=>structuredClone(await new Function('eda','return (async()=>{'+code+'})()')(eda)),
    place:async(_,a)=>{
      const designator=String(a.designator),placement={x:Number(a.x),y:Number(a.y)}
      events.push('place:'+designator);devices.set(state.page,{designator,...placement})
      return {deviceName:a.selectedName,lcsc:a.lcsc,componentId:designator,designator,designatorWritten:true,placement,frozen:a.frozen,instance:a.frozen,
        pins:positions().map(p=>({number:p.pinNumber,name:p.pinName,side:p.side,at:[p.x,p.y]}))}
    },geometry:async()=>positions(),wire:async(_,points,net)=>{
      events.push('wire:'+state.page);wires.push({primitiveId:state.page,pageUuid:state.page,net:net!,line:points.flat()});return {wireId:state.page}
    },label:async()=>{events.push('label');return 'label'}}
  const ctx={...io,first,stage:(_label:string)=>{},record:(name:string,_data:unknown)=>{
    assert(!records.has(name));records.add(name);events.push(name)
  }}
  const run=(saved?:SavedSheets)=>runSheets(input,ctx,saved)
  return {run,input,ctx,state,wires,events,records,pages,saves:()=>events.filter(e=>e.startsWith('save:'))}
}

test('四层副本先验回执再开窗，核实空板后绘图，重开前复核同一叠层，异常不重放',async t=>{
  const {drawStackModules}=await import('../src/agents/research/draw.ts')
  const root=mkdtempSync(join(realpathSync(tmpdir()),'sheets-stack-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const fault of ['receipt','reuse','owner','pcb','occupied','via','switched','drift','valid']){
    const copy=seedFixture(),{seed}=copy
    if(fault==='receipt')seed.saved.phys.pop()
    if(fault==='owner')copy.owner.teamUuid='foreign'
    if(fault==='via')Object.assign(copy.extra,{pcb_PrimitiveVia:{getAll:()=>[{}]}})
    const {input,ctx,state,pages,saves,events}=fixture(copy),closed:string[]=[]
    if(fault==='switched'){
      const read=copy.extra.sys_FileManager.getDocumentSource
      copy.extra.sys_FileManager.getDocumentSource=()=>{state.page='other';return read()}
    }
    let round=0,creates=0
    state.fault=fault
    const io:DrawSession={list:async()=>[],open:async()=>{
      state.project='';state.page='';round++
      if(round===2){pages.reverse();if(fault==='drift')copy.current.phys.pop()}
      return fault==='reuse'?seed.reopened.sessionId:'s'+round
    },create:async()=>{creates++;throw Error('unexpected')},invoke:async(_,code)=>ctx.read(code),
      close:async id=>{closed.push(id);return {status:'closed',sessionId:id}},
      call:async(_,args)=>({ok:true,data:await ctx.place(ctx.first,args)})}
    const dir=join(root,fault),result=await drawStackModules(input,dir,seed,{...io,geometry:ctx.geometry,wire:ctx.wire,label:ctx.label})
    assert.equal(result.ok,fault==='valid',fault+JSON.stringify(result.ok?'':result))
    assert.equal(creates,0);assert.equal(existsSync(join(dir,'pass.json')),result.ok)
    if(fault==='receipt')assert.equal(round,0)
    if(fault==='reuse')assert.equal(closed.length,0)
    if(fault==='switched'){assert(!result.ok&&result.issues[0].code==='CLEANUP_PENDING');assert.deepEqual(closed,[])}
    if(fault==='drift'||result.ok){
      assert.deepEqual(saves(),['save:'+seed.target.pageUuid,'save:b'])
      assert.deepEqual(closed,['s1','s2'])
      if(result.ok){assert.equal(result.value.reopened.binding.pcbUuid,seed.target.pcbUuid);assert.equal(result.value.reopened.summary.pages,2)}
    }else assert(!events.some(s=>s==='create'||s.startsWith('place:')||s.startsWith('save:')),fault)
  }
})

test('多页工程仅接管新窗口，跨页独立放置，重开不要求首页排第一，不得改写或遗漏图页',async t=>{
  const {drawModules}=await import('../src/agents/research/draw.ts')
  const root=mkdtempSync(join(realpathSync(tmpdir()),'sheets-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const fault of ['modules','dirty','unowned','extra','uid','pcb','ok']){
    const {input,ctx,state,pages,saves}=fixture(),closed:string[]=[],placed:string[]=[]
    let round=0,active=''
    const io:DrawSession={list:async()=>[{sessionId:'user',status:'alive'},...(active?[{sessionId:active,status:'alive'}]:[])],
      open:async()=>{
        assert(!active);state.project='';state.page=''
        if(++round===2){
          pages.reverse()
          if(fault==='extra')pages.push({...pages[0],uuid:'extra'})
          if(fault==='uid'||fault==='pcb')state.fault=fault
        }
        return active='s'+round
      },
      create:async()=>{assert.equal(round,1);state.project='p';return {projectId:'p',reused:false}},
      close:async id=>{assert.equal(id,active);closed.push(id);if(fault!=='dirty')active='';return {sessionId:id,status:'closed'}},
      invoke:async(id,code)=>{assert.equal(id,active);return ctx.read(code)},
      call:async(tool,args,c)=>{
        assert.equal(tool,'eda_place');assert.equal(round,1)
        const {eda}=c.session.state.design as {eda:typeof ctx.first & {positions:string[],placed:object}}
        assert.equal(eda.pageUuid,state.page);assert.equal(eda.sessionId,active)
        assert.equal(eda.positions.length,0);assert.deepEqual(eda.placed,{})
        placed.push(eda.pageUuid);eda.positions.push('occupied')
        const data=await ctx.place(eda,args)
        if(fault==='unowned')state.page='other'
        return {ok:true,data}
      }}
    if(fault==='modules')input.modules[1].refs=['J1']
    const dir=join(root,fault),result=await drawModules(input,dir,{...io,geometry:ctx.geometry,wire:ctx.wire,label:ctx.label})
    assert.equal(result.ok,fault==='ok',fault+JSON.stringify(result.ok?'':result))
    assert.equal(existsSync(join(dir,'pass.json')),result.ok)
    if(fault==='modules'){assert.equal(round,0);continue}
    if(fault==='unowned'){assert.deepEqual(closed,[]);assert.equal(placed.length,1);continue}
    assert.deepEqual(placed,['a','b']);assert.deepEqual(saves(),['save:a','save:b'])
    assert.deepEqual(closed,fault==='dirty'?['s1']:['s1','s2'])
    if(result.ok){
      assert.equal(result.value.reopened.summary.pages,2);assert.equal(result.value.saved.summary.parts,2)
      assert.equal(result.value.reopened.binding.pcbUuid,'pcb')
    }
  }
})

test('保存前写意图失败、活动页切换、未同步或工程图页集合变化，禁止落盘',async()=>{
  for(const fault of ['record','page','project','sync','extra']){
    const f=fixture(),record=f.ctx.record
    f.ctx.record=(name,data)=>{
      record(name,data)
      if(name!=='intent-save-P1')return
      if(fault==='record')throw Error('disk')
      if(fault==='page')f.state.page='b'
      if(fault==='project')f.state.project='wrong'
      if(fault==='extra')f.pages.push({...f.pages[0],uuid:'x'})
      f.state.fault=fault
    }
    await assert.rejects(f.run());assert(f.records.has('intent-save-P1'));assert.deepEqual(f.saves(),[],fault)
  }
})

test('保存结果不明或部分失败不重试，回读有 ERC 警告或全局脚号变化不交付',async()=>{
  for(const fault of ['unknown','switch','failed:a','failed:b','erc','global']){
    const f=fixture();f.state.fault=fault
    await assert.rejects(f.run())
    assert.deepEqual(f.saves(),['unknown','switch','failed:a'].includes(fault)?['save:a']:['save:a','save:b'],fault)
    assert(!f.records.has('saved-sheets-receipt'))
  }
})

test('重开拒绝同会话、错首页、损坏回执、模块漂移和新增页面，不激活、不写入',async()=>{
  for(const fault of ['session','page','receipt','input','extra','summary','binding','wire']){
    const f=fixture(),saved=await f.run();f.events.length=0
    if(fault!=='session')f.ctx.first.sessionId='reopened'
    if(fault==='page')f.ctx.first.pageUuid='b'
    if(fault==='receipt')saved.receipt.pages[0].endpoints=[]
    if(fault==='wire')saved.receipt.wires.pop()
    if(fault==='input')f.input.modules[0].id='other'
    if(fault==='extra')f.pages.push({...f.pages[0],uuid:'x'})
    if(fault==='summary')saved.summary.unused++
    if(fault==='binding')saved.binding.pages.forEach(p=>delete p.instances)
    await assert.rejects(f.run(saved));assert.deepEqual(f.events,[],fault)
  }
})

test('重开后缺线、改路径、警告或改网均拦截且无重复写入',async()=>{
  for(const fault of ['missing','path','erc','global','ncLost']){
    const f=fixture(),saved=await f.run();f.events.length=0
    f.ctx.first.sessionId='reopened';f.state.fault=fault
    if(fault==='missing')f.wires.pop()
    if(fault==='path')f.wires[0].line[0]++
    await assert.rejects(f.run(saved));assert(f.events.every(e=>e.startsWith('activate:')),fault)
  }
})

test('损坏的重开参数不能走首次写入分支',async()=>{
  const f=fixture()
  await assert.rejects(f.run(null as unknown as SavedSheets))
  assert.deepEqual(f.events,[])
})

test('重开后即使本地和导出 UID 一致，位号对应的实例也必须与首次保存相同',async()=>{
  const f=fixture(),saved=await f.run();f.events.length=0
  f.ctx.first.sessionId='reopened';f.state.fault='uid'
  await assert.rejects(f.run(saved))
  assert.deepEqual(f.saves(),[]);assert(f.records.has('reopened-sheets-receipt'))
})

test('全图首次分配的 UID 必须在逐页保存后保持稳定',async()=>{
  const f=fixture();f.state.fault='renumber'
  await assert.rejects(f.run())
  assert(f.events.indexOf('sheet-ids')>=0&&f.events.indexOf('sheet-ids')<f.events.indexOf('save:a'))
  assert(!f.records.has('saved-sheets-receipt'))
})

test('两次网表和网标相同，图页可见文字数量或布局不一致也需拦截',async()=>{
  for(const field of ['textCount','textBounds']){
    const f=fixture(),saved=await f.run(),snapshot=saved.receipt.pages[0].snapshot
    if(field==='textCount')snapshot.textCount++
    else snapshot.text!.minX++
    f.ctx.first.sessionId='reopened';f.events.length=0
    await assert.rejects(f.run(saved))
    assert(f.records.has('reopened-sheets-receipt'));assert.deepEqual(f.saves(),[])
  }
})

test('逐页保存和重开核对，允许初始末页、导线改号或方向变化，汇总包含未用脚',async()=>{
  const f=fixture(),saved=await f.run()
  assert.deepEqual(f.saves(),['save:a','save:b']);assert.equal(f.state.page,'b')
  for(const [key,action] of [['sheet-place-1','place:J1'],['sheet-place-2','place:J2'],['nc-P1','mark:a.2'],['nc-P2','mark:b.2'],['save-P1','save:a'],['save-P2','save:b']]){
    const before=f.events.indexOf('intent-'+key),after=f.events.indexOf(key)
    assert(before>=0&&before<f.events.indexOf(action)&&after>f.events.indexOf(action))
  }
  assert.deepEqual(saved.summary,{parts:2,pins:4,nets:1,pages:2,unused:2,erc:{errors:0,warnings:0},evidence:'tree'})
  f.events.length=0;f.ctx.first.sessionId='reopened'
  for(const w of f.wires){w.primitiveId+='-new';w.line=[...w.line.slice(-2),...w.line.slice(2,-2),...w.line.slice(0,2)]}
  const result=await f.run(saved)
  assert.notEqual(saved.sessionId,result.sessionId);assert.deepEqual(result.summary,saved.summary)
  assert.deepEqual(f.events,['activate:a','activate:b','reopened-sheets-receipt'])
  assert(f.records.has('saved-sheets-receipt'))
})
