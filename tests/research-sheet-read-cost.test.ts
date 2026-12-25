import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {readVerifiedSheets} from '../src/agents/research/sheet-readback.ts'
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
  return {pages,codes,events,run:()=>readVerifiedSheets(input,planned.value,binding,read)}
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
