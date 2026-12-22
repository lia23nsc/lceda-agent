import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {planSheets} from '../src/agents/research/sheets.ts'
import {readVerifiedSheets} from '../src/agents/research/sheet-readback.ts'
import {routeKey} from '../src/lceda/schematic-sheet.ts'

function fixture(fault=''){
  const identity={mpn:'DEMO',manufacturer:'Demo',package:'P'},pins=[{number:'1',name:'A'},{number:'2',name:'B'}]
  const c:Candidate={id:'K1',identity,source:'system',query:'DEMO',purpose:'接口',pins:pins.map(p=>({
    number:p.number,label:p.name,role:'passive',policy:p.number==='1'?'connect':'must-open',evidenceIds:['e']}))}
  const parts=['J1','J2'].map(ref=>({ref,spec:c.id,pins:{1:'BUS',2:'NC'}}))
  const result=compileProposal({parts},{candidates:[c],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(result.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',libraryUuid:'lib',deviceUuid:'d',symbolUuid:'s',
    footprintUuid:'f',pads:pins.length,pins}]))
  const frame={minX:0,minY:0,maxX:250,maxY:320},box={minX:50,minY:140,maxX:180,maxY:250}
  const input={design:{compiled:result.value,library},frame,modules:parts.map(({ref})=>({id:ref,refs:[ref]}))}
  const plan=planSheets(input)
  assert.ok(plan.ok)
  const pages=plan.value.pages.map(({id,area})=>({id,pageUuid:'uuid-'+id,intent:{area,partCount:1,
    expectedLabels:['BUS'],expectedRoutes:[routeKey('BUS',[{x:80,y:180},{x:100,y:180}])]}}))
  const target={projectId:'project',schematicUuid:'sch',pages}
  const events:string[]=[],codes:string[]=[]
  let project=fault==='foreign'?'other':'project',page='uuid-P1'
  const changed=(what:string)=>fault===what&&page==='uuid-P2'
  const link=(uuid:string)=>({uuid,libraryUuid:'lib'})
  const wires=pages.map(p=>({name:'BUS',id:'wire',globalNetName:'BUS',pageUuid:p.pageUuid}))
  if(fault==='treeMissing')wires.pop()
  if(fault==='treeExtra')wires.push({...wires[0],id:'another'})
  if(fault==='treeDuplicate')wires.push(wires[0])
  if(fault==='treeId')wires[1].id='other'
  if(fault==='treeNet')wires[1].globalNetName='GND'
  if(fault==='treePage')wires[1].pageUuid='unknown'
  const boards=[{schematic:{uuid:fault==='schematic'?'other':'sch',page:pages.map(p=>({uuid:p.pageUuid}))}}]
  if(fault==='missing')boards[0].schematic.page.pop()
  if(fault==='extra')boards[0].schematic.page.push({uuid:'other'})
  const eda={
    dmt_Board:{getAllBoardsInfo:()=>{
      if(project!=='project')events.push('unauthorized')
      if(fault==='during')project='other'
      return boards
    }},
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:project,owner:'private-owner'})},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:page,parentProjectUuid:project})},
    dmt_EditorControl:{openDocument:(id:string)=>{events.push('open:'+id);page=fault==='tab'?'foreign':id;return id},
      waitForDocumentReady:()=>fault!=='unready'},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:!changed('sync')})},
    sch_PrimitiveComponent:{getAll:(kind:string)=>{
      if(kind==='sheet')return [{primitiveId:'frame'}]
      assert.equal(kind,'part')
      const p=plan.value.pages.find(p=>p.id==='P'+page.at(-1))!.parts[0]
      const lazy=fault==='lazyUid'&&!events.some(e=>e.startsWith('JLCEDA:'))
      const uniqueId=lazy||changed('treeNoUid')?'':changed('treeReuse')?'id-J1':changed('treeChanged')?'new':'id-'+p.ref
      return [{primitiveId:'part',uniqueId,designator:changed('duplicate')?'J1':p.ref,x:p.x,y:p.y,component:link(changed('part')?'bad':'d'),
        symbol:link('s'),footprint:link('f'),manufacturer:'Demo',manufacturerId:'DEMO',supplier:'LCSC',supplierId:'C1'}]
    },getAllPinsByPrimitiveId:()=>[{pinNumber:'1',pinName:'A',x:changed('missPin')?110:100,y:180,noConnected:changed('wrongMark')},
        {pinNumber:'2',pinName:'B',x:changed('middle')?90:100,y:changed('unused')||changed('middle')?180:210,
          noConnected:changed('unknownMark')?undefined:!changed('missingMark')}]},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?(changed('frame')?{...frame,maxY:330}:frame):box},
    sch_PrimitiveWire:{getAll:()=>[{primitiveId:'wire',net:'BUS',line:[80,180,100,180]}]},
    sch_PrimitiveAttribute:{getAll:()=>changed('label')?[]:[{value:'BUS',parentPrimitiveId:'wire',primitiveId:'label',valueVisible:true}]},
    sch_Net:{getCurrentProjectAllNets:()=>fault.startsWith('empty')?[]:[{schematicUuid:'sch',nets:[{net:'BUS',wires}]}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>{
      events.push(type+':'+page)
      if(type==='JLCEDA')return {text:()=>JSON.stringify({projectId:changed('emptyProject')?'foreign':'project',
        components:Object.fromEntries(parts.slice(0,changed('emptyMissing')?1:2).map(({ref})=>['id-'+ref,{
          props:{Designator:fault==='treeSwap'?(ref==='J1'?'J2':'J1'):changed('emptyRef')?'wrong':ref,'Unique ID':changed('emptyId')?'other':'id-'+ref},
          pinInfoMap:changed('emptyPin')?{}:{1:{number:changed('emptyNumber')?'2':'1',name:changed('emptyName')?'B':'A',
            net:changed('emptyNet')?'WRONG':'BUS'},2:{number:'2',name:'B',net:changed('emptyNC')||changed('treeNC')?'BUS':''}}}]))})}
      assert.equal(type,'Protel2');return {
      text:()=>`PROTEL NETLIST 2.0\n(\nBUS\nJ1-1\n${fault==='partial'||fault==='emptyPartial'&&page==='uuid-P1'?'':'J2-1\n'}${fault==='repeat'?'J2-1\n':''})`}}},
    sch_Drc:{check:(...args:unknown[])=>{assert.deepEqual(args,[true,false,true]);events.push('erc:'+page)
      if(fault==='switch')project='other'
      return changed('warn')?[{type:'warn',owner:'private-owner'}]:fault==='error'?[{type:'error'}]:fault==='erc'?true:[]}}
  }
  const read=async(code:string)=>{
    codes.push(code)
    return new Function('eda','return (async()=>{'+code+'})()')(eda)
  }
  return {events,codes,target,plan:plan.value,run:()=>readVerifiedSheets(input,plan.value,target,read)}
}

test('已授权工程、图纸和页面集合不一致时拒绝切页，伪造计划或重复主机绑定不触发 SDK',async()=>{
  for(const fault of ['foreign','during','schematic','missing','extra','binding','plan']){
    const f=fixture(fault)
    if(fault==='binding')f.target.pages[1].pageUuid=f.target.pages[0].pageUuid
    if(fault==='plan')f.plan.links=[]
    assert(!(await f.run()).ok,fault)
    assert.deepEqual(f.events,[])
    if(['binding','plan'].includes(fault))assert.equal(f.codes.length,0)
  }
})

test('拒绝切换工程、错误图页、换料、错位、漏脚、图框变化、缺网标、未同步和非零 ERC',async()=>{
  for(const fault of ['switch','tab','unready','part','duplicate','missPin','unused','middle','frame','label','sync','warn','error','erc']){
    const f=fixture(fault),r=await f.run()
    assert(!r.ok,fault)
    assert.doesNotMatch(JSON.stringify(r),/private-owner/)
  }
})

test('全局 Protel2、工程网络树和逐页几何必须分别一致，导线 ID 只在所属图页中有效',async()=>{
  for(const fault of ['treeMissing','treeExtra','treeDuplicate','treeId','treeNet','treePage','partial','repeat'])
    assert(!(await fixture(fault).run()).ok,fault)
})

test('工程网络树为空时各页必须分别导出同一完整网表和本工程的器件唯一身份',async()=>{
  for(const fault of ['emptyId','emptyRef','emptyProject','emptyMissing','emptyPartial','emptyPin','emptyNumber','emptyName','emptyNet','emptyNC'])
    assert(!(await fixture(fault).run()).ok,fault)
  const f=fixture('empty'),r=await f.run()
  assert(r.ok,JSON.stringify(r))
  for(const type of ['Protel2','JLCEDA'])for(const id of ['uuid-P1','uuid-P2'])assert(f.events.includes(type+':'+id))
  assert.equal(r.value.evidence,'exports')
  assert.equal(r.value.wires.length,2)
  assert.deepEqual(r.value.uniqueIds,{J1:'id-J1',J2:'id-J2'})
})

test('工程网络树完整也必须逐位号核对实际 UID、官方导出及悬空脚',async()=>{
  for(const fault of ['treeChanged','treeSwap','treeNoUid','treeReuse','treeNC'])assert(!(await fixture(fault).run()).ok,fault)
  const f=fixture(),r=await f.run();assert(r.ok)
  assert.deepEqual(f.events.filter(e=>e.startsWith('JLCEDA:')),['JLCEDA:uuid-P2'])
  assert.deepEqual(r.value.uniqueIds,{J1:'id-J1',J2:'id-J2'})
})

test('首次导出后须重新读到本地图元 UID，ERC 通过仍须核对未用脚标识',async()=>{
  for(const fault of ['wrongMark','missingMark','unknownMark'])assert(!(await fixture(fault).run()).ok,fault)
  const f=fixture('lazyUid'),r=await f.run();assert(r.ok)
  assert.deepEqual(r.value.uniqueIds,{J1:'id-J1',J2:'id-J2'})
  assert(f.events.includes('JLCEDA:uuid-P1'))
})

test('只在原工程内激活已授权图页，核对单脚跨页支线、悬空脚及双零 ERC',async()=>{
  const f=fixture(),r=await f.run()
  assert(r.ok,JSON.stringify(r))
  assert.deepEqual(r.value.pages.map(p=>p.endpoints),[[{name:'BUS',pin:'J1.1'}],[{name:'BUS',pin:'J2.1'}]])
  assert.deepEqual(r.value.pages.map(p=>p.unused),[['J1.2'],['J2.2']])
  assert.deepEqual(r.value.erc,{errors:0,warnings:0})
  assert.equal(f.events.filter(e=>e.startsWith('erc:')).length,2)
  assert.doesNotMatch(f.codes.join('\n'),/eda\.\w+\.(?:save|create\w*|delete\w*|openProject|closeProject)\(|\.setState_\w+\(/)
  assert.doesNotMatch(JSON.stringify(r),/private-owner/)
})
