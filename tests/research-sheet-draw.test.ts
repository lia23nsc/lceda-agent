import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {drawSheets,type SheetIO} from '../src/agents/research/sheet-draw.ts'
import {readVerifiedSheets} from '../src/agents/research/sheet-readback.ts'

function fixture(fault=''){
  const pins=['A','B','C'].map((name,i)=>({name,number:String(i+1)}))
  const identity={mpn:'TEST',manufacturer:'Example',package:'P'}
  const c:Candidate={id:'K1',identity,source:'system',query:'TEST',purpose:'接口',pins:pins.map(p=>({
    number:p.number,label:p.name,role:'passive',policy:p.number==='3'?'must-open':'connect',evidenceIds:['e']}))}
  const parts=['J1','J2'].map(ref=>({ref,spec:c.id,pins:{1:'BUS',2:'GND',3:'NC'}}))
  const compiled=compileProposal({parts},{candidates:[c],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(compiled.ok)
  const ids=(n:number)=>({libraryUuid:'lib',deviceUuid:'a'.repeat(n),symbolUuid:'b'.repeat(n),footprintUuid:'c'.repeat(n)})
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',...ids(32),pads:3,pins}]))
  if(fault==='collision')library.get('J2')!.deviceUuid='d'.repeat(32)
  const input={design:{compiled:compiled.value,library},modules:parts.map(({ref})=>({id:ref,refs:[ref]})),separate:true}
  if(fault==='module')input.modules.pop()
  const first={projectId:'p',sessionId:'s',schematicUuid:'sch',schematicName:'Sheet',pageUuid:'first',pageName:'A'}
  const frames={minX:0,minY:0,maxX:1170,maxY:825},box={minX:200,minY:200,maxX:800,maxY:600}
  const item=(uuid:string,name:string)=>({uuid,name,parentSchematicUuid:'sch'})
  const pages=[item('first','A')],events:string[]=[],codes:string[]=[]
  if(fault==='occupied')pages.push(item('existing','X'))
  let project=fault==='project'?'wrong':'p',page=fault==='page'?'another':'first'
  const changed=(when:string)=>page==='next'&&fault===when
  type Link={uuid:string,libraryUuid:string}
  type Device={primitiveId:string,designator:string,x:number,y:number,component:Link,symbol:Link,footprint:Link}
  const devices=new Map<string,Device>()
  const wires:{primitiveId:string,pageUuid:string,line:number[],net:string}[]=[],labels=new Set<string>()
  const marked=new Set<string>()
  const pinsOf=({x,y,designator}:Device)=>pins.map(({name,number},i)=>{
    const key=designator+'.'+number
    return {pinNumber:number,pinName:name,x:x-30,y:y+20-i*20,
      getState_NoConnected:()=>fault==='occupiedNC'&&number==='1'||marked.has(key),
      toAsync:()=>{let pending=false;return {setState_NoConnected:(v:boolean)=>{pending=v},done:()=>{
        events.push('nc:'+key);assert.equal(pending,true)
        if(fault!=='ncSilent')marked.add(key)
        if(fault==='ncSwitch')project='wrong'
        if(fault==='ncLost')throw Error('lost receipt')
      }}}}
  })
  const eda={
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:fault==='sch'?'wrong':'sch',name:'Sheet',page:pages}}]},
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:project}),waitForReady:()=>fault!=='unready'},
    dmt_Schematic:{createSchematicPage:(id:string)=>{
      assert.equal(id,'sch');events.push('create');pages.push(item('next',fault==='duplicateName'?'A':'B'))
      if(fault==='unknown')throw Error('private detail')
      if(fault==='extra')pages.push(item('extra','C'))
      if(fault==='switch')project='wrong'
      return fault==='duplicate'?'first':'next'
    },getSchematicPageInfo:(id:string)=>fault==='parent'?item('other','B'):pages.find(p=>p.uuid===id)},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:page,parentProjectUuid:project})},
    dmt_EditorControl:{openDocument:(id:string)=>{page=fault==='tab'?'other':id;return id},waitForDocumentReady:()=>true},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:!changed('sync')})},
    sch_PrimitiveComponent:{getAll:(type:string)=>{
      if(type==='sheet')return [{primitiveId:'frame'}]
      if(fault==='busy'||changed('used'))return [{primitiveId:'existing'}]
      const d=devices.get(page)
      return d?[{...d,uniqueId:'id-'+d.designator,manufacturer:'Example',manufacturerId:'TEST',supplier:'LCSC',supplierId:'C1'}]:[]
    },getAllPinsByPrimitiveId:()=>pinsOf(devices.get(page)!).map(p=>changed('physical')?{...p,pinName:'wrong'}:p)},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?(changed('frame')?{...frames,maxX:1180}:frames):box},
    sch_PrimitiveWire:{getAll:()=>wires.filter(w=>w.pageUuid===page)},
    sch_PrimitiveAttribute:{getAll:()=>wires.filter(w=>w.pageUuid===page&&labels.has(w.primitiveId)).map(w=>(
      {primitiveId:'attr-'+w.primitiveId,value:w.net,valueVisible:true,parentPrimitiveId:w.primitiveId}))},
    sch_Net:{getCurrentProjectAllNets:()=>[{schematicUuid:'sch',nets:['BUS','GND'].map(net=>({net,
      wires:wires.filter(w=>w.net===net).map(w=>({pageUuid:w.pageUuid,id:w.primitiveId,globalNetName:net}))}))}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>({text:()=>type==='Protel2'?
      `PROTEL NETLIST 2.0\n(\nBUS\nJ1-1\nJ2-1\n)\n(\nGND\nJ1-2\nJ2-2\n)`:
      JSON.stringify({projectId:'p',components:Object.fromEntries(parts.map(({ref})=>['id-'+ref,{
        props:{'Unique ID':'id-'+ref,Designator:ref},pinInfoMap:{1:{...pins[0],net:'BUS'},2:{...pins[1],net:'GND'},3:{...pins[2],net:''}}}]))})})},
    sch_Drc:{check:()=>[]}
  }
  const io:SheetIO={read:async code=>{codes.push(code);return new Function('eda','return (async()=>{'+code+'})()')(eda)},
    place:async(ctx,args)=>{
      assert.equal(ctx.pageUuid,page);assert.equal(ctx.pageName,pages.find(p=>p.uuid===page)?.name)
      const ref=String(args.designator),componentId='dev-'+ref,x=Number(args.x),y=Number(args.y)
      events.push('place:'+ref)
      const instance=ids(16),link=(uuid:string)=>({uuid,libraryUuid:'lib'})
      if(changed('alias'))instance.symbolUuid='e'.repeat(16)
      if(changed('invalid'))instance.symbolUuid='missing'
      const d={primitiveId:componentId,designator:ref,x,y,component:link(instance.deviceUuid),symbol:link(instance.symbolUuid),
        footprint:link(instance.footprintUuid)}
      devices.set(page,d)
      if(changed('afterPlace'))project='wrong'
      return {deviceName:args.selectedName,lcsc:args.lcsc,componentId,designator:ref,designatorWritten:true,
        placement:{x,y:changed('moved')?y+1:y},frozen:args.frozen,instance,
        pins:pinsOf(d).map(p=>({number:p.pinNumber,name:changed('pin')?'wrong':p.pinName,side:'left',at:[p.x,p.y]}))}
    },geometry:async(ctx,id)=>{
      assert.equal(ctx.pageUuid,page);const d=devices.get(page)!;assert.equal(d.primitiveId,id)
      return pinsOf(d).map(p=>({...p,pinId:p.pinNumber,side:'left',length:10,x:changed('geom')?p.x+1:p.x}))
    },wire:async(ctx,points,net,documentWire)=>{
      assert.equal(ctx.pageUuid,page);assert(documentWire&&net);events.push('wire:'+page)
      const wireId='w'+wires.length
      wires.push({primitiveId:wireId,line:points.flat(),pageUuid:page,net})
      if(fault==='afterWire')project='wrong'
      return {wireId:fault==='wire'?'':wireId}
    },label:async(ctx,x,y,net)=>{
      assert.equal(ctx.pageUuid,page);events.push('label:'+page)
      const w=wires.at(-1)!;assert.equal(w.net,net);assert.deepEqual([x,y],w.line.slice(0,2))
      if(fault!=='silent')labels.add(w.primitiveId)
      return fault==='label'?'':'attr-'+w.primitiveId
    }}
  return {events,codes,wires,devices,io,input,marked,run:()=>drawSheets(input,first,io)}
}

test('首页授权或核准模块异常不写，建页身份或图框不确定禁止放置及重试',async()=>{
  for(const fault of ['project','page','sch','occupied','busy','module','unknown','unready','extra','parent','duplicate',
    'duplicateName','switch','tab','sync','used','frame']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault)
    assert.deepEqual(f.events,['project','page','sch','occupied','busy','module'].includes(fault)?[]:['create'],fault)
    assert.doesNotMatch(JSON.stringify(r),/private detail/)
  }
})

test('两页全部实际身份、别名、脚表及坐标核对完成前不写任何导线',async()=>{
  for(const fault of ['alias','collision','invalid','afterPlace','moved','pin','physical','geom']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault);assert.deepEqual(f.events,['create','place:J1','place:J2'],fault)
  }
})

test('写线中途异常或可见网标丢失禁止继续下一页',async()=>{
  for(const fault of ['wire','afterWire','label','silent']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault);assert(!f.events.includes('wire:next'))
    if(fault!=='silent')assert.equal(f.wires.length,1)
    if(['wire','afterWire'].includes(fault))assert(!f.events.includes('label:first'))
  }
})

test('仅标记已授权未用脚，拒绝静默失败、失去回执、工程切换和既有误标，禁止补写或继续布线',async()=>{
  for(const fault of ['ncSilent','ncLost','ncSwitch','occupiedNC']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault);assert.equal(f.wires.length,0)
    assert.deepEqual(f.events.filter(e=>e.startsWith('nc:')),fault==='occupiedNC'?[]:['nc:J1.3'])
  }
  const f=fixture(),r=await f.run();assert(r.ok)
  assert.deepEqual([...f.marked],['J1.3','J2.3'])
})

test('跨页单脚完整直出，保存及重开同一绑定复查，拒绝工程别名漂移和身份替换',async()=>{
  const f=fixture(),pending=f.run()
  f.input.design.library.clear()
  const r=await pending
  assert(r.ok,JSON.stringify(r))
  assert.deepEqual(f.events.slice(0,3),['create','place:J1','place:J2'])
  assert.deepEqual(f.wires.map(w=>w.pageUuid),['first','first','next','next'])
  assert.deepEqual(f.wires.map(w=>w.line.length),[4,6,4,6])
  const {input,plan,binding}=r.value
  const read=()=>readVerifiedSheets(input,plan,binding,f.io.read)
  assert.deepEqual(plan.pages.map(p=>p.endpoints.length),[2,2]);assert((await read()).ok)
  assert((await read()).ok)
  const d=f.devices.get('next')!
  d.component.uuid='e'.repeat(16);assert(!(await read()).ok)
  d.component.uuid='a'.repeat(16);d.primitiveId='another';assert(!(await read()).ok)
  assert.doesNotMatch(f.codes.join('\n'),/eda\.\w+\.(?:save|delete\w*|openProject|closeProject)\(/)
})
