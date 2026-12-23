import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,readdirSync,realpathSync,rmdirSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{type TestContext} from 'node:test'
import {runPairProbe} from '../scripts/pcb-pair-probe.ts'
import type {LibrarySession} from '../src/agents/research/library-session.ts'

// Execute the actual editor snippets against a private in-memory PCB. No CLI process is started.
const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor
function editor(t:TestContext,fault=''){
  const dir=join(realpathSync(tmpdir()),'pair-probe-'+randomUUID())
  t.after(()=>{
    if(!existsSync(dir))return
    for(const name of readdirSync(dir))unlinkSync(join(dir,name))
    rmdirSync(dir)
  })
  let session='',project='',created=false
  const events:string[]=[],pads:object[]=[],lines:{startX:number,endX:number,primitiveId:string}[]=[],outlines:object[]=[],fills:object[]=[],pairs:object[]=[]
  const empty=Object.fromEntries(['Component','Via','Pour','Poured','Region','Arc','Attribute','Image','String','Dimension','Object']
    .map(k=>['pcb_Primitive'+k,{getAll:()=>fault===k?[{}]:[]}]))
  const eda={...empty,sys_Environment:{getUserInfo:()=>({ready:true})},
    dmt_Project:{getCurrentProjectInfo:()=>project?{uuid:project}:null,getReadyState:()=>project?'ready':'notLoaded',
      createProject:()=>{assert(!created);created=true;events.push('create');return 'project'},
      openProject:(id:string)=>{assert.equal(id,'project');project=id;return true},waitForReady:()=>fault!=='timeout'},
    dmt_Board:{getAllBoardsInfo:()=>[{pcb:{uuid:'pcb'},schematic:{uuid:'sch',page:[{uuid:'page'}]}}]},
    dmt_EditorControl:{openDocument:()=>true,waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:'pcb',parentProjectUuid:project})},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>2,getAllLayers:()=>[1,2].map(id=>({id,type:'SIGNAL',layerStatus:1})),
      getStackup:()=>({layers:[1,2].map(layerId=>({kind:'copper',layerId,zIndex:layerId}))})},
    pcb_MathPolygon:{createPolygon:(path:unknown)=>({getSource:()=>path}),createComplexPolygon:(path:unknown)=>({getSource:()=>path})},
    pcb_PrimitivePolyline:{getAll:()=>outlines,create:(_:string,layer:number,polygon:object,lineWidth:number)=>
      outlines.push({primitiveId:'outline',net:null,layer,polygon,lineWidth:fault==='outline'?1:lineWidth})},
    pcb_PrimitivePad:{getAll:()=>pads,create:(layer:number,padNumber:string,x:number,y:number,rotation:number,pad:unknown,net:string,hole:null)=>
      pads.push({primitiveId:'pad'+padNumber,layer,padNumber,x:x+Number(fault==='port'),y,rotation,pad,net,hole})},
    pcb_PrimitiveFill:{getAll:()=>fills,create:(layer:number,poly:object,net:string,fillMode:number)=>
      fills.push({primitiveId:'fill',layer,net,fillMode,lineWidth:0.2,complexPolygon:fault==='cutout'?{getSource:()=>[0,0,'L',1,1]}:poly})},
    pcb_PrimitiveLine:{getAll:()=>lines,create:(net:string,layer:number,startX:number,startY:number,endX:number,endY:number,lineWidth:number)=>{
      if(fault==='midway')pairs.length=0
      const x=(n:number)=>n===160||n===640?n:Math.round(n*10)/10+(fault==='translated'?0.1:0)
      const line={primitiveId:fault==='collision'?'outline':net+lines.length,net,layer,startX:x(startX),startY,endX:x(endX),endY,lineWidth}
      return lines.push(line)}},
    pcb_Drc:{getAllDifferentialPairs:()=>pairs,createDifferentialPair:(name:string,positiveNet:string,negativeNet:string)=>
      !!pairs.push({name,positiveNet,negativeNet:fault==='pair'?positiveNet:negativeNet}),check:()=>true,
      checkDetailed:()=>({state:'passed',failedItems:0,totalCount:Number(fault==='drc'),violations:[],checkedAt:1})},
    pcb_Document:{save:()=>{events.push('save');if(fault==='saved-bend')lines[1].startX+=0.1
      if(fault==='saved-id')lines[1].primitiveId='new'
      return true},
      getRatlines:()=>({items:[],hasMore:false,total:0,nextCursor:fault==='rats'?'more':undefined})}}
  const io:LibrarySession={
    list:async()=>['user',session].filter(Boolean).map(sessionId=>({sessionId,status:'alive'})),
    open:async()=>{assert(!session);session=created?'second':'first';events.push(session);project=''
      if(created&&fault==='changed')Object.assign(lines[0],{primitiveId:'changed'})
      if(created&&fault==='reopened-bend')lines[1].startX+=0.1
      if(created&&fault==='float')lines[1].startX+=1e-13
      return fault==='occupied'?'user':session},
    invoke:async(id,code)=>{assert.equal(id,session);return JSON.parse(JSON.stringify(await new AsyncFunction('eda',code)(eda)))},
    close:async id=>{assert.equal(id,session);events.push('close');if(fault!=='close')session='';return {status:'closed',sessionId:id}}
  }
  return {dir,events,lines,run:(args=['--run',dir])=>runPairProbe(args,io,async()=>{})}
}

test('pair probe requires explicit opt-in and a new external destination before opening a window',async t=>{
  const {dir,events,run}=editor(t)
  for(const args of [[],[dir],['--run',dir,'resume'],['--run',dir,'--bend','--bend'],['--run',tmpdir()],['--run',join(import.meta.dirname,'bad-output')]])
    await assert.rejects(run(args))
  assert.deepEqual(events,[])
})

test('extra primitives, bad terminals, ground or polarity prevent routing and release the owned session',async t=>{
  for(const fault of ['Via','Image','String','Dimension','Object','cutout','port','pair','outline']){
    const {run,events,lines}=editor(t,fault)
    await assert.rejects(run(),fault)
    assert.deepEqual(events,['first','create','close']);assert.deepEqual(lines,[])
  }
})

test('loss of registration after one trace cancels the second trace and save',async t=>{
  const {events,lines,run}=editor(t,'midway')
  await assert.rejects(run())
  assert.equal(lines.length,1);assert.deepEqual(events,['first','create','close'])
})

test('no result on duplicate IDs, DRC errors, incomplete ratlines, a changed reopen or an unconfirmed close',async t=>{
  for(const fault of ['collision','drc','rats','changed','close','occupied','timeout']){
    const {dir,events,run}=editor(t,fault)
    await assert.rejects(run(),fault)
    assert.equal(existsSync(join(dir,'summary.json')),false)
    assert.equal(events.includes('second'),fault==='changed')
    assert.equal(events.filter(e=>e==='close').length,fault==='occupied'?0:fault==='changed'?2:1)
  }
})

test('a single project survives both independent PCB reads and both owned sessions close',async t=>{
  const {dir,events,run}=editor(t)
  const result=await run()
  assert.deepEqual(result.lengthMil,[480,480]);assert.equal(result.skewMil,0)
  assert.deepEqual(events,['first','create','save','close','second','close'])
  assert(existsSync(join(dir,'summary.json')))
})

test('explicit --bend checks six grid-aligned traces with measured coupling on save and reopen',async t=>{
  const {dir,events,lines,run}=editor(t,'float')
  const result=await run(['--run',dir,'--bend'])
  assert.match(result.scope,/45/);assert.equal(lines.length,6)
  const length=360+120*Math.SQRT2,unpaired=12.4+(30-12.4)/Math.SQRT2
  assert(result.lengthMil.every(x=>Math.abs(x-length)<1e-9));assert(result.skewMil<1e-9)
  assert(result.uncoupledMil.every(x=>Math.abs(x-unpaired)<1e-9))
  assert(Math.abs(result.coupledMil-length+unpaired)<1e-9)
  assert(Math.abs(result.gapMil[1]-(42.4/Math.SQRT2-8))<1e-9)
  assert.deepEqual(events,['first','create','save','close','second','close'])
})

test('jointly moved bends and drift after save or reopen never count as measured success',async t=>{
  for(const fault of ['translated','saved-bend','saved-id','reopened-bend']){
    const {dir,events,run}=editor(t,fault)
    await assert.rejects(run(['--run',dir,'--bend']),fault)
    assert(!existsSync(join(dir,'summary.json')))
    assert.equal(events.includes('save'),fault!=='translated')
    assert.equal(events.filter(e=>e==='close').length,fault==='reopened-bend'?2:1)
  }
})
