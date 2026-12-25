import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,realpathSync,existsSync,readdirSync,rmdirSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{type TestContext} from 'node:test'
import {runStackPairProbe} from '../scripts/pcb-stack-pair-probe.ts'
import type {LibrarySession} from '../src/agents/research/library-session.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

const AsyncFunction=Object.getPrototypeOf(async()=>{}).constructor

// Run the production editor snippets in a private in-memory editor and keep the user's session separate.
function editor(t:TestContext,n:4|6|8=4,fault='',actual=seedFixture(n).seed){
  const parent=mkdtempSync(join(realpathSync(tmpdir()),'stack-pair-')),dir=join(parent,'out')
  t.after(()=>{
    if(existsSync(dir)){for(const name of readdirSync(dir))unlinkSync(join(dir,name));rmdirSync(dir)}
    rmdirSync(parent)
  })
  const seed=structuredClone(actual),{target:{projectId,pcbUuid,schematicUuid,pageUuid},name,team}=seed
  const owner={uuid:projectId,friendlyName:name,teamUuid:team},physical=structuredClone(seed.reopened)
  const events:string[]=[],pads:object[]=[],fills:object[]=[],outlines:object[]=[],pairs:object[]=[]
  const lines:{primitiveId:string,startX:number,startY:number,endX:number,endY:number}[]=[]
  let session='',project='',doc='',opens=0,checks=0
  const empty=Object.fromEntries(['Component','Via','Pour','Poured','Region','Arc','Attribute','Image','String','Dimension','Object']
    .map(k=>['pcb_Primitive'+k,{getAll:()=>fault===k?[{}]:[]}]))
  const padField=<T>(key:string,v:T)=>({['getState_'+key]:()=>v})
  const polygon=(path:unknown)=>({getSource:()=>path})
  const eda={...empty,sys_Environment:{getUserInfo:()=>({ready:true})},
    dmt_Project:{getCurrentProjectInfo:()=>project?{...owner,uuid:project}:null,getReadyState:()=>project?'ready':'notLoaded',
      getProjectInfo:(id:string)=>id===projectId?owner:null,
      openProject:(id:string)=>{assert.equal(id,projectId);project=fault==='project'?'unrelated':id;return true},waitForReady:()=>true},
    dmt_Board:{getAllBoardsInfo:()=>[{pcb:{uuid:fault==='board'?'elsewhere':pcbUuid},schematic:{uuid:schematicUuid,
      page:[{uuid:pageUuid},...(fault==='page'?[{uuid:'unexpected'}]:[])]}}]},
    dmt_EditorControl:{openDocument:(id:string)=>{doc=id;return true},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:doc,parentProjectUuid:project})},
    sch_PrimitiveComponent:{getAll:()=>fault==='occupied-sheet'?[{}]:[]},sch_PrimitiveWire:{getAll:()=>[]},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>physical.stack.count,getAllLayers:()=>physical.stack.layers,getStackup:()=>physical.stack.stackup},
    sys_FileManager:{getDocumentSource:()=>['{"type":"DOCHEAD"}||'+JSON.stringify({docType:'PCB',uuid:pcbUuid,
      client:'4.1',version:'4.1',updateTime:1})+'|',...physical.phys,''].join('\n')},
    pcb_MathPolygon:{createPolygon:polygon,createComplexPolygon:polygon},
    pcb_PrimitivePolyline:{getAll:()=>outlines,create:(_:string,layer:number,polygon:object,lineWidth:number)=>{
      events.push('outline');return outlines.push({primitiveId:'outline',net:null,layer,polygon,lineWidth})}},
    pcb_PrimitivePad:{getAll:()=>pads,create:(layer:number,padNumber:string,x:number,y:number,rotation:number,pad:unknown,net:string,
      hole:unknown,ox=0,oy=0,angle=0,metal=true,padType=0)=>pads.push({primitiveId:'pad'+padNumber,layer,padNumber,x,y,rotation,pad,net,hole,padType,
        ...padField('Metallization',metal&&fault!=='unplated'),holeOffsetX:ox+Number(fault==='off-centre'),holeOffsetY:oy,holeRotation:angle,
        specialPad:fault==='special'&&hole?[[1,2,pad]]:[]})},
    pcb_PrimitiveFill:{getAll:()=>fills,create:(layer:number,poly:object,net:string,fillMode:number)=>
      fills.push({primitiveId:'fill',layer:fault==='reference'?2:layer,net,fillMode,lineWidth:0.2,
        complexPolygon:fault==='void'?polygon([0,0,'L',1,1]):poly})},
    pcb_PrimitiveLine:{getAll:()=>lines,create:(net:string,layer:number,startX:number,startY:number,endX:number,endY:number,lineWidth:number)=>{
      events.push('line')
      const x=(n:number)=>Math.round(n*10)/10
      lines.push({primitiveId:net+lines.length,net,layer,startX:x(startX),startY,endX:x(endX),endY,lineWidth} as typeof lines[number])
      if(fault==='midway')pairs.length=0
      if(fault==='mid-stack')physical.phys[0]=physical.phys[1]
      return lines.at(-1)}},
    pcb_Drc:{getAllDifferentialPairs:()=>pairs,createDifferentialPair:(name:string,positiveNet:string,negativeNet:string)=>
      !!pairs.push({name,positiveNet,negativeNet:fault==='polarity'?positiveNet:negativeNet}),check:()=>{
      checks++;if(fault==='drc-drift')pairs.length=0
      return fault!=='drc'&&(fault!=='reopen-drc'||opens===1)},
      checkDetailed:()=>({state:'passed',failedItems:0,totalCount:Number(fault==='drc-detail'),violations:[],checkedAt:checks})},
    pcb_Document:{save:()=>{
      events.push('save')
      if(fault==='saved-identity')lines[0].primitiveId='modified'
      return fault!=='save'
    },getRatlines:()=>({items:[],hasMore:fault==='rats',total:0})}}
  const io:LibrarySession={
    list:async()=>['user',session].filter(Boolean).map(sessionId=>({sessionId,status:'alive'})),
    open:async()=>{assert(!session);session=++opens===1?'probe-first':'probe-reopened';project='';doc='';events.push(session)
      if(opens===1&&fault==='stack')physical.phys[0]=physical.phys[1]
      if(opens===2&&fault==='reopen-stack')physical.phys[0]=physical.phys[1]
      if(opens===2&&fault==='reopen-geometry')lines[0].endX+=0.1
      if(opens===2&&fault==='float')lines[0].endX+=1e-13
      return fault==='existing'?'user':session},
    invoke:async(id,code)=>{assert.equal(id,session);return JSON.parse(JSON.stringify(await new AsyncFunction('eda',code)(eda)))},
    close:async id=>{assert.equal(id,session);events.push('close');if(fault!=='close')session='';return {status:'closed',sessionId:id}}
  }
  return {seed,dir,events,lines,run:(options:{layer:1|2,bend:boolean}={layer:1,bend:false},out=dir)=>
    runStackPairProbe(seed,out,options,io,async()=>{})}
}

test('physical seed, side and exclusive external destination are checked before requesting a window',async t=>{
  const {seed,events,run}=editor(t)
  await assert.rejects(run({layer:15 as 1,bend:false}))
  await assert.rejects(run({layer:1,bend:false},join(import.meta.dirname,'invalid')))
  seed.reopened.sessionId=seed.saved.sessionId
  await assert.rejects(run())
  assert.deepEqual(events,[])
})

test('wrong board or page, occupied seed, unknown inventory, and changed stack stop before any writes',async t=>{
  for(const fault of ['board','page','occupied-sheet','Via','stack']){
    const f=editor(t,4,fault);await assert.rejects(f.run(),fault)
    assert.deepEqual(f.events,['probe-first','close'],fault)
  }
})

test('never close or reuse a user window or a window with an uncertain project',async t=>{
  for(const fault of ['project','existing']){
    const f=editor(t,4,fault);await assert.rejects(f.run(),fault)
    assert.deepEqual(f.events,['probe-first'],fault)
    assert.equal(JSON.parse(readFileSync(join(f.dir,'stopped.json'),'utf8')).cleanupPending,true)
  }
})

test('plated round ground anchor, adjacent solid fill and exact pair registration must be read back before routing',async t=>{
  for(const fault of ['unplated','off-centre','special','reference','void','polarity','midway','mid-stack']){
    const f=editor(t,4,fault);await assert.rejects(f.run(),fault)
    assert.deepEqual(f.events,['probe-first','outline',...(fault.startsWith('mid')?['line']:[]),'close'],fault)
  }
})

test('official DRC and ratlines are prerequisites to save and their inventory must remain stable',async t=>{
  for(const fault of ['drc','drc-detail','rats','drc-drift']){
    const f=editor(t,4,fault);await assert.rejects(f.run(),fault)
    assert(!f.events.includes('save')&&!f.events.includes('probe-reopened'),fault)
    assert.equal(f.events.at(-1),'close')
  }
})

test('uncertain save, geometry, changed stack or close cannot produce a success receipt',async t=>{
  for(const fault of ['save','saved-identity','close','reopen-stack','reopen-geometry','reopen-drc']){
    const f=editor(t,4,fault);await assert.rejects(f.run(),fault)
    assert.equal(f.events.includes('probe-reopened'),fault.startsWith('reopen'),fault)
    assert.equal(f.events.filter(x=>x==='save').length,1)
    assert(!existsSync(join(f.dir,'summary.json')))
  }
})

test('four, six and eight-layer fixtures exercise same-side trace, adjacent physical plane and serial close/reopen',async t=>{
  for(const n of [4,6,8] as const)for(const [layer,bend] of [[1,false],[2,true]] as const){
    const f=editor(t,n,'float'),result=await f.run({layer,bend})
    assert.equal(result.referenceId,layer===1?15:n+12)
    assert.deepEqual([result.layerCount,result.layer,result.drc,result.ratlines,result.impedance,result.finishedBoard],
      [n,layer,true,0,'UNVERIFIED','UNVERIFIED'])
    const length=bend?360+120*Math.SQRT2:480
    assert(result.lengthMil.every(l=>Math.abs(l-length)<1e-8));assert(result.skewMil<1e-8)
    assert.deepEqual(f.events,['probe-first','outline',...Array(bend?6:2).fill('line'),'save','close','probe-reopened','close'])
    assert(existsSync(join(f.dir,'closed-saved.json'))&&existsSync(join(f.dir,'closed-reopened.json'))&&existsSync(join(f.dir,'summary.json')))
  }
})
