import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {readVerifiedSheets,withSheetReads} from '../src/agents/research/sheet-readback.ts'
import {planSheets} from '../src/agents/research/sheets.ts'
import {routeKey} from '../src/lceda/schematic-sheet.ts'

function fixture(fault=''){
  const refs=['J1','J2','J3','J4'],pins=[{number:'1',name:'A'},{number:'2',name:'B'}]
  const candidates:Candidate[]=[{id:'K1',identity:{mpn:'DEMO',manufacturer:'Demo',package:'P'},
    source:'system',query:'DEMO',purpose:'接口',pins:pins.map(p=>({number:p.number,label:p.name,role:'passive',
      policy:p.number==='1'?'connect':'must-open',evidenceIds:['e']}))}]
  const parts=refs.map(ref=>({ref,spec:'K1',pins:{1:'BUS',2:'NC'}}))
  const compiled=compileProposal({parts},{candidates,check:()=>({ok:true,value:true,warnings:[]})})
  assert(compiled.ok)
  const library=new Map(refs.map(ref=>[ref,{...candidates[0].identity,lcsc:'C1',libraryUuid:'lib',deviceUuid:'d',
    symbolUuid:'s',footprintUuid:'f',pads:pins.length,pins}]))
  const input={design:{compiled:compiled.value,library},frame:{minX:0,minY:0,maxX:250,maxY:320},
    modules:refs.map(ref=>({id:ref,refs:[ref]})),separate:true}
  const planned=planSheets(input)
  assert(planned.ok,JSON.stringify(planned))
  assert.equal(planned.value.pages.length,4)
  const pages=planned.value.pages.map(({id,area})=>({id,pageUuid:'uuid-'+id,intent:{area,partCount:1,
    expectedLabels:['BUS'],expectedRoutes:[routeKey('BUS',[{x:80,y:180},{x:100,y:180}])]}}))
  const binding={projectId:'project',schematicUuid:'sch',pages}
  const events:string[]=[],codes:string[]=[],state={page:pages[0].pageUuid,afterSnapshot:false}
  const componentRows=()=>{
    const p=planned.value.pages.find(p=>'uuid-'+p.id===state.page)!,source=p.parts[0]
    return [{primitiveId:state.afterSnapshot&&fault==='primitiveId'?'replacement-'+source.ref:'primitive-'+source.ref,
      uniqueId:state.afterSnapshot&&fault==='uniqueId'?'replacement-'+source.ref:'uid-'+source.ref,
      designator:source.ref,x:source.x,y:source.y,manufacturer:'Demo',manufacturerId:'DEMO',
      supplier:'LCSC',supplierId:'C1',component:{uuid:'d',libraryUuid:'lib'},
      symbol:{uuid:'s',libraryUuid:'lib'},footprint:{uuid:'f',libraryUuid:'lib'}}]
  }
  const frame={primitiveId:'frame'},box={minX:50,minY:140,maxX:180,maxY:250}
  const pageWire=(pageUuid:string)=>({primitiveId:'wire-'+pageUuid,net:'BUS',line:[80,180,100,180]})
  const eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:'project'})},
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:'sch',page:pages.map(p=>({uuid:p.pageUuid}))}}]},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:state.page,parentProjectUuid:'project'})},
    dmt_EditorControl:{openDocument:(uuid:string)=>{events.push('activate:'+uuid);state.page=uuid},waitForDocumentReady:()=>true},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true})},
    sch_PrimitiveComponent:{getAll:(kind:string)=>kind==='sheet'?[frame]:componentRows(),
      getAllPinsByPrimitiveId:()=>[{pinNumber:'1',pinName:'A',x:100,y:180,noConnected:false},
        {pinNumber:'2',pinName:'B',x:100,y:210,noConnected:true}]},
    sch_Primitive:{getPrimitivesBBox:(ids:string[])=>{
      if(ids.includes('label')&&fault)state.afterSnapshot=true
      return ids.includes('frame')?{minX:0,minY:0,maxX:250,maxY:320}:box}},
    sch_PrimitiveWire:{getAll:()=>[pageWire(state.page)]},
    sch_PrimitiveAttribute:{getAll:()=>[{primitiveId:'label',parentPrimitiveId:'wire-'+state.page,value:'BUS',valueVisible:true}]},
    sch_Drc:{check:()=>{events.push('erc:'+state.page);return []}},
    sch_Net:{getCurrentProjectAllNets:()=>[{schematicUuid:'sch',nets:[{net:'BUS',
      wires:pages.map(p=>({id:'wire-'+p.pageUuid,pageUuid:p.pageUuid,globalNetName:'BUS'}))}]}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>{
      events.push('export:'+type)
      if(type==='Protel2')return {text:()=> 'PROTEL NETLIST 2.0\n(\nBUS\n'+refs.map(ref=>ref+'-1').join('\n')+'\n)'}
      const components=Object.fromEntries(refs.map((ref,i)=>['uid-'+ref,{props:{'Unique ID':'uid-'+ref,Designator:ref},
        pinInfoMap:{1:{number:'1',name:'A',net:'BUS'},2:{number:'2',name:'B',net:''}}}]))
      return {text:()=>JSON.stringify({projectId:'project',components})}
    }}
  }
  const read=async(code:string)=>{codes.push(code);return new Function('eda','return (async()=>{'+code+'})()')(eda)}
  return {pages,codes,events,run:(observe?:(row:unknown)=>void)=>readVerifiedSheets(input,planned.value,binding,read,observe)}
}

test('four-page baseline counts reads, activations, ERC, and exports separately',async()=>{
  const f=fixture(),result=await f.run()
  assert(result.ok,JSON.stringify(result))
  assert.equal(result.value.pages.length,4)
  assert.equal(f.codes.length,f.pages.length*2+1)
  assert.equal(f.events.filter(e=>e.startsWith('activate:')).length,4)
  assert.equal(f.events.filter(e=>e.startsWith('erc:')).length,4)
  assert.deepEqual(f.events.filter(e=>e.startsWith('export:')).sort(),['export:JLCEDA','export:Protel2'])
})

test('a device primitive ID or source UID change during page read blocks the design',async()=>{
  for(const fault of ['primitiveId','uniqueId']){
    const f=fixture(fault),result=await f.run()
    assert.equal(result.ok,false,fault)
    assert.equal(result.issues[0]?.path,'/sheets/P1/identity',fault)
    assert.equal(f.events.filter(e=>e.startsWith('activate:')).length,1,fault)
    assert.equal(f.events.filter(e=>e.startsWith('erc:')).length,1,fault)
    assert.equal(f.events.some(e=>e.startsWith('export:')),false,fault)
  }
})

test('四页读取计数与实际调用一致，身份失效后不计未执行的导出',async()=>{
  for(const fault of ['', 'primitiveId']){
    const f=fixture(fault),readStats:unknown[]=[]
    const result=await f.run(row=>readStats.push(row))
    assert.equal(result.ok,!fault)
    assert.equal(readStats.length,1,'每次读取单列宿主统计')
    assert.deepEqual(result,await fixture(fault).run())
    assert.partialDeepStrictEqual(readStats[0],{sourceReads:1,pageActivations:f.events.filter(e=>e.startsWith('activate:')).length,
      sdkInvokes:f.codes.length,netlistExports:f.events.filter(e=>e.startsWith('export:')).length,invalidations:fault?1:0})
  }
})

test('并发任务分别记录读图，第一页失效不会污染另一任务的导入计数',async()=>{
  const run=async(fault:string)=>{
    const f=fixture(fault),rows:unknown[]=[]
    const read=()=>f.run()
    const gate=await withSheetReads(row=>rows.push(row),read)
    assert.equal(gate.ok,!fault)
    assert.equal(rows.length,1,'任务入口应捕获内部读图，不向签名回执添加统计')
    assert.partialDeepStrictEqual(rows[0],{sourceReads:1,sdkInvokes:f.codes.length,pageActivations:fault?1:4,
      invalidations:fault?1:0,netlistExports:fault?0:2})
  }
  await Promise.all([run(''),run('uniqueId')])
})

test('读图对照只接受同条件同阶段的完整样本，调用减少和耗时增长分列',async()=>{
  const {compareReadCost}=await import('../src/agents/research/command.ts')
  const row={version:1,stage:'import',sourceReads:3,pageActivations:12,netlistExports:6,sdkInvokes:39,
    invalidations:0,elapsedMs:100}
  const before={mode:'simulation',pages:4,scenario:'four-page-import',outcome:'ok',row}
  const after={...before,row:{...row,sdkInvokes:27,elapsedMs:125}}
  const compare=compareReadCost
  const delta=compare(before,after)
  assert.deepEqual(delta?.sdkInvokes,{change:-12,reductionPct:12/39*100})
  assert.deepEqual(delta?.elapsedMs,{change:25,reductionPct:-25})
  for(const change of [{mode:'live'},{pages:3},{scenario:'other'},{outcome:'uid-replaced'},
    ...[{stage:'place'},{sdkInvokes:undefined},{elapsedMs:NaN},{netlistExports:-1},{pageActivations:2.5},
      {invalidations:1},{sourceReads:2},{version:2}].map(fields=>({row:{...after.row,...fields}}))]){
    assert.equal(compare(before,{...after,...change}),undefined)
  }
  assert.deepEqual(compare({...before,row:{...row,elapsedMs:0}},after)?.elapsedMs,{change:125})
})
