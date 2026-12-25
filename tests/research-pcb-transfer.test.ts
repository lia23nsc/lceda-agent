import assert from 'node:assert/strict'
import test from 'node:test'
import {routeKey} from '../src/lceda/schematic-sheet.ts'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {planSheets} from '../src/agents/research/sheets.ts'
import type {SheetBinding} from '../src/agents/research/sheet-readback.ts'
import {inspectPcb,pcbObservation,pcbScope,pcbSource,readPcb,transferPcb,type PcbObservation} from '../src/agents/research/pcb-transfer.ts'

function fixture(fault='',refs=['J7','J12']){
  const identity={mpn:'DEMO',manufacturer:'Demo',package:'P'},pins=[{number:'1',name:'A'},{number:'2',name:'B'}]
  const candidate:Candidate={id:'K1',identity,source:'system',query:'DEMO',purpose:'接口',pins:pins.map(p=>({
    number:p.number,label:p.name,role:'passive',policy:p.number==='1'?'connect':'must-open',evidenceIds:['e']}))}
  const parts=refs.map(ref=>({ref,spec:candidate.id,pins:{1:'BUS',2:'NC'}}))
  const compiled=compileProposal({parts},{candidates:[candidate],check:()=>({ok:true,value:true,warnings:[]})})
  assert(compiled.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',libraryUuid:'lib',deviceUuid:'d',symbolUuid:'s',
    footprintUuid:'f',pads:pins.length,pins}]))
  const frame={minX:0,minY:0,maxX:250,maxY:320},box={minX:50,minY:140,maxX:180,maxY:250}
  const input={design:{compiled:compiled.value,library},frame,modules:parts.map(({ref})=>({id:ref,refs:[ref]}))}
  const planned=planSheets(input)
  assert(planned.ok)
  const plan=planned.value,pages=plan.pages.map(({id,area})=>({id,pageUuid:'uuid-'+id,intent:{area,partCount:1,
    expectedLabels:['BUS'],expectedRoutes:[routeKey('BUS',[{x:80,y:180},{x:100,y:180}])]}}))
  const binding:SheetBinding={projectId:'project',schematicUuid:'sch',pages}
  const target={input,plan,binding,pcbUuid:'pcb',uniqueIds:Object.fromEntries(refs.map(ref=>[ref,'uid'+ref]))}
  const state={project:'project',active:pages[0].pageUuid,imported:false,dirty:false,changed:fault==='wrongPin',native:0,count:2,reassigned:false}
  const schUid=(ref:string)=>state.reassigned&&ref==='J7'?'reassigned':'uid'+ref
  const events:string[]=[],records=new Map<string,unknown>()
  const link=(uuid:string)=>({uuid,libraryUuid:'lib'})
  const alias=fault==='alias'||fault==='forgedAlias'
  const id=(s:string)=>alias?s.repeat(16):s
  const components=parts.map(({ref},i)=>({designator:ref,primitiveId:'comp'+i,uniqueId:'uid'+ref,manufacturer:'Demo',
    manufacturerId:'DEMO',supplier:'LCSC',supplierId:'C1',component:link(id('d')),footprint:link(id('f')),
    x:200*i-100,y:-250,rotation:90,layer:i?2:1}))
  if(alias){
    const ids=(n:number)=>({libraryUuid:'lib',deviceUuid:'d'.repeat(n),symbolUuid:'a'.repeat(n),footprintUuid:'f'.repeat(n)})
    for(const d of library.values())Object.assign(d,ids(32))
    const next=planSheets(input);assert(next.ok);Object.assign(plan,next.value)
    binding.pages.forEach((page,i)=>page.instances={[parts[i].ref]:{componentId:components[i].primitiveId,frozen:ids(32),instance:ids(16)}})
  }
  const pads=components.flatMap((c,i)=>pins.map(({number},j)=>({primitiveId:c.primitiveId+'p'+number,
    padNumber:number,net:j?'':'BUS',x:c.x,y:c.y-50+100*j,layer:i?2:12,rotation:90,
    pad:i?['RECT',60,20,12]:['ELLIPSE',70,70],hole:i?null:['ROUND',40],holeOffsetX:0,holeOffsetY:0,
    metallization:!i,padType:0,getState_ParentComponentPrimitiveId:()=>c.primitiveId})))
  const empty={getAll:()=>[]}
  const eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:state.project,private:'private detail'})},
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:'sch',page:pages.map(p=>({uuid:p.pageUuid}))},
      pcb:{uuid:fault==='foreign'?'other':'pcb'}}]},
    dmt_EditorControl:{openDocument:(u:string)=>{events.push('open:'+u);state.active=u==='pcb'&&fault==='tab'?'other':u},
      waitForDocumentReady:(u:string)=>u!=='pcb'||fault!=='unready'},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:state.active,parentProjectUuid:state.project})},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true})},
    sch_PrimitiveComponent:{getAll:(kind:string)=>{
      if(kind==='sheet')return [{primitiveId:'frame'}]
      const p=plan.pages.find(p=>state.active==='uuid-'+p.id)!.parts[0]
      return [{...components.find(c=>c.designator===p.ref),uniqueId:fault==='foreignUid'?'other'+p.ref:schUid(p.ref),
        x:p.x,y:p.y,symbol:link(alias?id('a'):'s')}]},
      getAllPinsByPrimitiveId:()=>[{pinNumber:'1',pinName:'A',x:100,y:180,noConnected:fault==='wireMarkedNC'},
        {pinNumber:'2',pinName:'B',x:100,y:210,noConnected:fault!=='openWithoutNC'}]},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?frame:box},
    sch_PrimitiveWire:{getAll:()=>[{primitiveId:'wire',net:'BUS',line:[80,180,100,180]}]},
    sch_PrimitiveAttribute:{getAll:()=>[{value:'BUS',parentPrimitiveId:'wire',primitiveId:'label',valueVisible:true}]},
    sch_Drc:{check:()=>fault==='erc'&&state.active==='uuid-P2'?[{}]:[]},
    sch_Net:{getCurrentProjectAllNets:()=>[{schematicUuid:'sch',nets:[{net:'BUS',wires:pages.map(p=>({
      id:'wire',pageUuid:p.pageUuid,globalNetName:'BUS'}))}]}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>({text:()=>type==='Protel2'?
      ['PROTEL NETLIST 2.0','(','BUS',...refs.filter(ref=>fault!=='missingPage'||ref!=='J12').map(ref=>ref+'-1'),')'].join('\n'):
      JSON.stringify({export:++state.native,projectId:'project',components:Object.fromEntries(parts.map(({ref})=>[schUid(ref),{
        props:{'Unique ID':schUid(ref),Designator:ref},pinInfoMap:{1:{number:'1',name:'A',net:'BUS'},2:{number:'2',name:'B',net:state.changed?'BUS':''}}}]))})})},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>state.count,getAllLayers:()=>[1,2].map(id=>({id,type:'SIGNAL',layerStatus:1})),
      getStackup:()=>({layers:(fault==='layers'?[1,15,16,2]:[1,2]).map((layerId,zIndex)=>({kind:'copper',layerId,zIndex}))})},
    pcb_Primitive:{getPrimitivesBBox:([id]:string[])=>{
      const c=components.find(c=>c.primitiveId===id)!
      return {minX:c.x-50,maxX:c.x+50,minY:c.y-100,maxY:c.y+(fault==='bbox'?20:100)} }},
    pcb_PrimitiveComponent:{getAll:()=>state.imported||fault==='occupied'?components:[]},
    pcb_PrimitivePad:{getAll:()=>state.imported||fault==='oldPad'?pads:[],modify:(id:string,{net}:{net:string})=>{
      events.push('modify:'+id);const p=pads.find(p=>p.primitiveId===id)!
      if(fault==='exception')throw Error('private detail')
      if(fault!=='silent')p.net=net
      if(fault==='during')state.project='other'
      if(fault==='duringRoute')state.dirty=true
      if(fault==='duringStack')state.count=4
      if(fault==='repairUidChanged')state.reassigned=true
      if(fault==='drift')pads[0].x+=2
      if(fault==='changedNext')pads[1].net='OTHER'
      return p}},
    pcb_PrimitiveLine:{getAll:()=>fault==='trace'||state.dirty?[{layer:1}]:[]},pcb_PrimitivePolyline:empty,
    pcb_PrimitiveVia:{getAll:()=>fault==='via'?[{}]:[]},pcb_PrimitivePour:empty,pcb_PrimitiveFill:empty,
    pcb_PrimitiveRegion:empty,pcb_PrimitiveArc:empty,pcb_PrimitiveString:empty,pcb_PrimitivePoured:empty,
    pcb_PrimitiveDimension:empty,pcb_PrimitiveAttribute:empty,pcb_PrimitiveImage:empty,
    pcb_PrimitiveObject:{getAll:()=>fault==='oldObject'?[{}]:[]},
    pcb_Document:{importChanges:(s:string)=>{
      events.push('import:'+s);state.imported=true
      if(fault==='timeout')throw Error('private detail')
      if(fault==='switched')state.project='other'
      if(fault==='importUidChanged')state.reassigned=true
      if(fault==='extra')components.push({...components[0],designator:'J2',primitiveId:'extra'})
      if(fault==='mpn')components[0].manufacturerId='changed'
      if(fault==='footprint')components[0].footprint.uuid='other'
      if(fault==='forgedAlias')components[0].footprint.uuid='b'.repeat(16)
      if(fault==='duplicate')components[0].designator=components[1].designator
      if(fault==='uid')components[0].uniqueId='other'
      return fault!=='failed'}}
  }
  let calls=0
  const read=async(code:string)=>{
    calls++
    return structuredClone(await new Function('eda','return (async()=>{'+code+'})()')(eda))
  }
  const record=(name:string,data:unknown)=>{
    events.push(name);records.set(name,structuredClone(data))
    if(name==='intent-pcb-import'&&fault==='staleSource')state.changed=true
    if(name==='intent-pcb-repair'){
      if(fault==='log')throw Error('private detail')
      if(fault==='race')pads[0].net='CHANGED'
      if(fault==='changedSource')state.changed=true
      if(fault==='oldRoute')state.dirty=true
      if(fault==='before')state.project='other'
    }
  }
  return {target,read,pads,records,events,state,calls:()=>calls,run:()=>transferPcb(target,{read,record}),
    check:()=>readPcb(target,read),writes:()=>events.filter(e=>/^(import|modify):/.test(e))}
}

test('四页导入按阶段检查调用次数与实际写入，保留三次来源核验',async()=>{
  for(const [fault,path,passes,extra] of [['','',3,2],['staleSource','/pcb/import',2,0],
    ['importUidChanged','/pcb/source-after-import',3,1]] as const){
    const f=fixture(fault,['J7','J12','J13','J14']),result=await f.run()
    const count=f.target.plan.pages.length
    assert.equal(count,4)
    assert.equal(result.ok?'':result.issues[0].path,path)
    assert.equal(f.calls(),passes*(count*2+1)+extra)
    assert.equal(f.events.filter(e=>e.startsWith('open:uuid-')).length,count*passes)
    assert.equal(f.state.native,passes)
    assert.deepEqual(f.writes(),fault==='staleSource'?[]:['import:sch'])
    assert.equal(f.records.has('pcb-verified'),result.ok)
  }
})

test('跨页漏脚、ERC、PCB 归属、层序或空板证据异常时不导入也不清理',async()=>{
  for(const fault of ['missingPage','erc','wrongPin','foreignUid','foreign','tab','unready','layers','occupied','oldPad','trace','via','oldObject','staleSource']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault);assert.deepEqual(f.writes(),[],fault)
    if(fault==='foreign')assert(!f.events.includes('open:pcb'))
  }
})

test('原理图已连脚误标未连接或未用脚漏标时禁止导入 PCB',async()=>{
  for(const fault of ['wireMarkedNC','openWithoutNC']){
    const f=fixture(fault)
    assert(!(await f.run()).ok,fault);assert.deepEqual(f.writes(),[]);assert(!f.events.includes('open:pcb'))
  }
})

test('与验收回执逐位核对唯一身份，当前原理图、导出与 PCB 全部一致也不得替代旧回执',async()=>{
  for(const uniqueIds of [undefined,{}, {J7:'uidJ7'},{J7:'uidJ7',J12:'uidJ12',J9:'extra'},
    {J7:'uidJ7',J12:'uidJ7'},{J7:'uidJ12',J12:'uidJ7'},{J7:'uidJ7',J12:'uidJ12 '}]){
    const f=fixture()
    Object.assign(f.target,{uniqueIds})
    const r=await f.run()
    assert(!r.ok,JSON.stringify(uniqueIds));assert.equal(r.issues[0].path,'/pcb/identities')
    assert.deepEqual(f.writes(),[]);assert(!f.events.includes('open:pcb'));assert.equal(f.records.size,0)
    f.state.imported=true
    assert(!(await f.check()).ok);assert(!f.events.includes('open:pcb'))
  }
})

test('原理图绑定的 PCB UUID 与导入目标不符时不得切换文档',async()=>{
  for(const pcbUuid of ['other','']){
    const f=fixture();f.target.binding.pcbUuid=pcbUuid
    const result=await f.run()
    assert(!result.ok);assert.equal(result.issues[0].path,'/pcb/binding');assert.deepEqual(f.events,[])
  }
  const f=fixture();f.target.binding.pcbUuid='pcb'
  assert((await f.run()).ok)
})

for(const fault of ['importUidChanged','repairUidChanged'])test(`原理图与导出网表同步身份重分配时不得确认旧 PCB ${fault}`,async()=>{
  const f=fixture(fault),repair=fault==='repairUidChanged'
  if(repair)f.pads[0].net='ERR'
  const r=await f.run()
  assert(!r.ok);assert(!f.records.has('pcb-verified'))
  assert.equal(r.issues[0].path,repair?'/pcb/source-after-repair':'/pcb/source-after-import')
  assert.deepEqual(f.writes(),repair?['import:sch','modify:comp0p1']:['import:sch'])
  const current=await pcbSource(f.target,f.read)
  assert(!current.ok);assert.equal(current.issues[0].path,'/pcb/identities')
})

test('导入异常、额外器件、换料或物理身份漂移不得重试或借修网通过',async()=>{
  for(const fault of ['failed','timeout','switched','extra','mpn','footprint','forgedAlias','duplicate','uid','bbox']){
    const f=fixture(fault);f.pads[0].net='WRONG'
    const r=await f.run()
    assert(!r.ok,fault);assert.deepEqual(f.writes(),['import:sch'],fault)
    assert.doesNotMatch(JSON.stringify(r),/private detail/)
  }
})

test('修网前核对归属、重复和漏脚、旋转、焊盘孔径、镀层、装配面和间距',async()=>{
  for(const change of [{primitiveId:'other'},{padNumber:'2'},{rotation:NaN},{pad:['NGON',80,6]},
    {hole:['ROUND',75]},{hole:['SLOT',30,35]},{metallization:false},{holeOffsetY:4},
    {getState_ParentComponentPrimitiveId:()=>'comp1'},{y:-200},{padType:1},{layer:2},{pad:['RECT',0,2,0]}]){
    const f=fixture();Object.assign(f.pads[0],change,{net:'WRONG'})
    assert(!(await f.run()).ok,JSON.stringify(change));assert.deepEqual(f.writes(),['import:sch'])
  }
  for(const change of ['missing','duplicate','surface']){
    const f=fixture();f.pads[0].net='WRONG'
    if(change==='missing')f.pads.pop()
    if(change==='duplicate')f.pads.push(f.pads[0])
    if(change==='surface')f.pads[2].layer=1
    assert(!(await f.run()).ok,change);assert.deepEqual(f.writes(),['import:sch'])
  }
})

test('修正前快照变化或记录失败不得写，回执中断或静默失败不重放',async()=>{
  for(const fault of ['log','before','oldRoute','race','changedSource','exception','during','changedNext','duringStack','duringRoute','silent','drift']){
    const f=fixture(fault);f.pads[0].net='ERR';f.pads[1].net='BUS'
    assert(!(await f.run()).ok,fault)
    const count=['log','before','oldRoute','race','changedSource'].includes(fault)?0:['silent','drift'].includes(fault)?2:1
    assert.equal(f.writes().length,1+count,fault)
  }
  const f=fixture();f.pads[0].net='ERR'
  assert(!(await transferPcb(f.target,{read:f.read})).ok);assert.deepEqual(f.writes(),['import:sch'])
})

test('仅接受绘制时绑定的项目库别名，正常布局和布线后仍可只读复查',async()=>{
  const f=fixture('alias'),result=await f.run()
  assert(result.ok,JSON.stringify(result));assert.equal(result.value.parts[0].footprintUuid,'f'.repeat(16))
  f.state.dirty=true
  assert.deepEqual(await f.check(),result);assert.deepEqual(f.writes(),['import:sch'])
})

test('PCB 项目库的嵌套器件标识须与项目、原理图实例和封装同时绑定',async()=>{
  const f=fixture('alias'),source=await pcbSource(f.target,f.read)
  assert(source.ok);f.state.imported=true
  const input=await f.read(pcbScope(f.target)+pcbObservation+'return observe();') as PcbObservation
  const verify=()=>inspectPcb(f.target,input,source.value.ids,source.value.nets)
  const c=input.components[0],device={uuid:c.deviceUuid,name:'Demo',source:''},fp=c.footprintUuid
  Object.assign(c,{libraryUuid:f.target.binding.projectId,deviceUuid:device})
  assert.equal(verify().changes.length,0)
  for(const bad of [{libraryUuid:'other'},{deviceUuid:{...device,uuid:'x'}},{deviceUuid:device.uuid},
    {deviceUuid:null},{footprintUuid:'forged'}]){
    const prior={...c};Object.assign(c,bad);assert.throws(verify);Object.assign(c,prior)
  }
})

test('SDK 的 0.1 mil 焊盘中心和尺寸量化最多导致单侧 0.075 mil 偏差',async()=>{
  const f=fixture(),src=await pcbSource(f.target,f.read)
  assert(src.ok);f.state.imported=true
  const raw=await f.read(pcbScope(f.target)+pcbObservation+'return observe();') as PcbObservation
  const verify=()=>inspectPcb(f.target,raw,src.value.ids,src.value.nets)
  const c=raw.components[0],p=raw.pads[0]
  c.bbox.minX=p.x-p.pad[2]/2+0.058
  assert.equal(verify().changes.length,0)
  c.bbox.minX+=0.02
  assert.throws(verify)
})

test('布局复用同一已核验原理图来源及现场探针，错网仅报告并保留实测值',async()=>{
  const f=fixture(),src=await pcbSource(f.target,f.read)
  assert(src.ok);assert(!f.events.includes('open:pcb'))
  assert.equal(f.state.native,1)
  const {ids,nets}=src.value
  assert.equal(ids.get('J12'),'uidJ12');assert.equal(nets.get('J7.2'),'')
  f.state.imported=true;f.pads[0].net='ERR'
  const raw=await f.read(pcbScope(f.target)+pcbObservation+'return observe();') as PcbObservation
  const {snapshot,changes}=inspectPcb(f.target,raw,ids,nets)
  assert.deepEqual(changes,[{ref:'J7',number:'1',id:'comp0p1',from:'ERR',net:'BUS'}])
  assert.equal(snapshot.parts[0].pads[0].net,'ERR');assert.deepEqual(f.writes(),[])
  f.state.changed=true;assert(!(await pcbSource(f.target,f.read)).ok)
})

test('只按官方全网逐脚纠正一次并实测，保留错网、悬空和修正证据，重读不得写入',async()=>{
  const f=fixture();f.pads[0].net='ERR';f.pads[1].net='BUS'
  const result=await f.run()
  assert(result.ok,JSON.stringify(result));assert.deepEqual(f.writes(),['import:sch','modify:comp0p1','modify:comp0p2'])
  assert.match(JSON.stringify(f.records.get('intent-pcb-repair')),/ERR/)
  assert.deepEqual(f.records.get('pcb-verified'),result.value)
  assert.deepEqual(await f.check(),result)
  f.pads[1].net='BUS';assert(!(await f.check()).ok);assert(!(await f.run()).ok)
  assert.equal(f.writes().length,3)
})

test('快照使用板上绝对 mil、原生旋转、当前朝向边界、孔径和贴装面，调用中改输入无效',async()=>{
  const f=fixture(),pending=f.run()
  f.target.input.design.library.clear();f.target.pcbUuid='other';f.target.uniqueIds.J7='changed'
  const result=await pending
  assert(result.ok,JSON.stringify(result));assert.deepEqual(f.writes(),['import:sch'])
  const {unit,parts,layers}=result.value
  assert.equal(unit,'mil');assert.deepEqual(layers.copperOrder,[1,2])
  const header=parts.find(p=>p.ref==='J7')!,smd=parts.find(p=>p.ref==='J12')!
  assert.deepEqual(header.bbox,{minX:-150,maxX:-50,minY:-350,maxY:-150})
  assert.deepEqual(header.pads.map(p=>[p.number,p.net,p.hole,p.plated,p.layer]),[['1','BUS',40,true,12],['2','',40,true,12]])
  assert.deepEqual(smd.pads.map(p=>[p.x,p.y,p.w,p.h,p.rotation,p.layer,p.hole]),[[100,-300,60,20,90,2,null],[100,-200,60,20,90,2,null]])
  assert.equal(smd.rotation,90);assert.equal(smd.layer,2)
})
