import assert from 'node:assert/strict'
import {routeKey} from '../src/lceda/schematic-sheet.ts'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {placePcb,readPlacedPcb,type PlacedBoard} from '../src/agents/research/pcb-place-run.ts'
import {readPcb} from '../src/agents/research/pcb-transfer.ts'
import {planSheets} from '../src/agents/research/sheets.ts'
import type {seedFixture} from './research-pcb-stack-seed-fixture.ts'

export async function pcbFixture(copy?:ReturnType<typeof seedFixture>){
  const refs=['C1','J1','U1'],nets=['VCC','GND'],pins=nets.map((name,i)=>({number:String(i+1),name}))
  const candidates:Candidate[]=refs.map((ref,i)=>({id:'K'+(i+1),source:ref,query:ref,purpose:'供电',
    identity:{manufacturer:'Example',mpn:ref,package:'P'},pins:pins.map(({number,name})=>({
      number,label:name,role:'passive',policy:'connect',evidenceIds:[ref]}))}))
  const compiled=compileProposal({parts:refs.map((ref,i)=>({ref,spec:candidates[i].id,pins:{1:'VCC',2:'GND'}}))},
    {candidates,check:()=>({ok:true,value:null,warnings:[]})})
  assert(compiled.ok)
  const library=new Map(refs.map((ref,i)=>[ref,{...candidates[i].identity,lcsc:'C'+(i+1),libraryUuid:'lib',deviceUuid:'d'+ref,
    symbolUuid:'s'+ref,footprintUuid:'f'+ref,pads:pins.length,pins,...(i===2?{}:{rating:i?{kind:'header'}:{kind:'bypass',nf:100}})}]))
  const frame={minX:0,minY:0,maxX:1170,maxY:825},box={minX:80,minY:140,maxX:1000,maxY:700}
  const input={design:{compiled:compiled.value,library},frame,modules:[{id:'power',refs}]}
  const planned=planSheets(input);assert(planned.ok)
  const plan=planned.value,page=plan.pages[0],tracks=page.parts.flatMap(({x,y,ref})=>nets.map((net,i)=>({
    net,primitiveId:ref+net,line:[x-40,y+i*20,x-20,y+i*20]})))
  const intent={area:page.area,partCount:refs.length,expectedLabels:tracks.map(t=>t.net),expectedRoutes:tracks.map(({net,line:[x,y,z,w]})=>
    routeKey(net,[{x,y},{x:z,y:w}]))}
  const {projectId,schematicUuid,pageUuid,pcbUuid}=copy?.seed.target??{projectId:'p',schematicUuid:'sch',pageUuid:'a',pcbUuid:'pcb'}
  const binding={projectId,schematicUuid,pages:[{id:page.id,pageUuid,intent}],...(copy?{pcbUuid}:{})}
  const uniqueIds=Object.fromEntries(refs.map(ref=>[ref,'uid'+ref]))
  const target={input,plan,binding,pcbUuid,uniqueIds,...(copy?{stack:copy.seed}:{})}
  const state={active:pageUuid,project:projectId,pcb:pcbUuid,fault:'',count:copy?4:2}
  const link=(uuid:string)=>({libraryUuid:'lib',uuid}),events:string[]=[]
  const schematic=page.parts.map(({ref,x,y,lcsc})=>({primitiveId:ref,designator:ref,x,y,uniqueId:'uid'+ref,
    manufacturer:'Example',manufacturerId:ref,supplier:'LCSC',supplierId:lcsc,component:link('d'+ref),symbol:link('s'+ref),footprint:link('f'+ref)}))
  const components=structuredClone(schematic).map((c,i)=>({...c,x:-500,y:i*300,rotation:0,layer:1,primitiveLock:false}))
  const pads=components.flatMap(c=>pins.map(({number,name},i)=>{
    const header=c.designator==='J1',size=header?60:12
    return {primitiveId:c.primitiveId+'p'+number,padNumber:number,net:name,x:c.x+(i?1:-1)*(header?50:20),y:c.y,
      layer:header?12:1,rotation:0,pad:['RECT',size,size,0],metallization:header,hole:header?['ROUND',36]:null,
      holeOffsetX:0,holeOffsetY:0,parentComponentPrimitiveId:c.primitiveId,padType:0}
  }))
  const lines:{primitiveId:string,net:string,layer:number,lineWidth:number,polygon:{getSource:()=>(string|number)[]}}[]=[]
  const attrs=refs.map(ref=>({primitiveId:'attr'+ref,parentPrimitiveId:ref,layer:3,key:'Designator',value:ref}))
  const empty={getAll:()=>[]},extras:unknown[]=[]
  const eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:state.project}),getProjectInfo:()=>copy?.owner},
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:schematicUuid,page:[{uuid:pageUuid}]},pcb:{uuid:state.pcb}}]},
    dmt_EditorControl:{openDocument:(id:string)=>{state.active=id},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:state.active,parentProjectUuid:state.project})},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true})},
    sch_PrimitiveComponent:{getAll:(kind:string)=>kind==='sheet'?[{primitiveId:'frame'}]:schematic,
      getAllPinsByPrimitiveId:(id:string)=>{const c=schematic.find(c=>c.primitiveId===id)!
        return pins.map(({number,name},i)=>({pinNumber:number,pinName:name,x:c.x-20,y:c.y+20*i,noConnected:false}))}},
    sch_Primitive:{getPrimitivesBBox:([id]:string[])=>id==='frame'?frame:box},
    sch_PrimitiveWire:{getAll:()=>tracks},sch_PrimitiveAttribute:{getAll:()=>tracks.map(t=>({value:t.net,
      parentPrimitiveId:t.primitiveId,primitiveId:'attr'+t.primitiveId,valueVisible:true}))},
    sch_Drc:{check:()=>state.fault==='erc'?[{}]:[]},sch_Net:{getCurrentProjectAllNets:()=>[{schematicUuid,
      nets:nets.map(net=>({net,wires:refs.map(ref=>({pageUuid,id:ref+net,globalNetName:net}))}))}]},
    sch_ManufactureData:{getNetlistFile:(_:string,type:string)=>({text:()=>type==='Protel2'?'PROTEL NETLIST 2.0\n'+nets.map((n,i)=>
      '(\n'+n+'\n'+refs.map(r=>r+'-'+(i+1)).join('\n')+'\n)').join('\n'):JSON.stringify({projectId,components:Object.fromEntries(
        schematic.map(({uniqueId,designator})=>[uniqueId,{props:{'Unique ID':uniqueId,Designator:designator},
          pinInfoMap:Object.fromEntries(pins.map(p=>[p.number,{...p,net:p.name}]))}]))})})},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>state.count,getAllLayers:()=>[1,2].map(id=>({id,type:'SIGNAL',layerStatus:1})),
      getStackup:()=>({layers:[1,2].map((layerId,zIndex)=>({kind:'copper',layerId,zIndex}))})},
    pcb_Primitive:{getPrimitivesBBox:([id]:string[])=>{
      const local=pads.filter(p=>p.parentComponentPrimitiveId===id),gap=id==='J1'?40:12
      const xs=local.map(p=>p.x),ys=local.map(p=>p.y)
      return {minX:Math.min(...xs)-gap,maxX:Math.max(...xs)+gap,minY:Math.min(...ys)-gap,maxY:Math.max(...ys)+gap}
    }},
    pcb_PrimitivePad:{getAll:()=>pads},pcb_PrimitiveAttribute:{getAll:()=>attrs},
    pcb_PrimitiveComponent:{getAll:()=>components,get:(id:string)=>components.find(c=>c.primitiveId===id),
      modify:(id:string,m:{x:number,y:number,rotation:number})=>{
        const c=components.find(c=>c.primitiveId===id)!;events.push('move:'+id)
        if(state.fault==='unknown')throw Error('private')
        if(state.fault==='silent')return c
        const q=m.rotation/90
        for(const pad of pads.filter(p=>p.parentComponentPrimitiveId===id)){
          const x=pad.x-c.x,y=pad.y-c.y
          pad.x=m.x+[x,-y,-x,y][q];pad.y=m.y+[y,x,-y,-x][q];pad.rotation=m.rotation
        }
        if(state.fault==='switch')state.active='other'
        if(state.fault==='drift')pads[0].x++
        if(state.fault==='attribute')attrs.pop()
        return Object.assign(c,m)
      }},
    pcb_PrimitiveLine:empty,pcb_PrimitiveArc:empty,pcb_PrimitiveRegion:empty,pcb_PrimitivePour:empty,
    pcb_PrimitivePoured:empty,pcb_PrimitiveFill:empty,pcb_PrimitiveString:empty,pcb_PrimitiveDimension:empty,
    pcb_PrimitiveVia:{getAll:()=>extras},pcb_PrimitiveImage:empty,pcb_PrimitiveObject:empty,
    pcb_MathPolygon:{createPolygon:(source:(string|number)[])=>({getSource:()=>source})},
    pcb_PrimitivePolyline:{getAll:()=>lines,create:(net:string,layer:number,polygon:typeof lines[number]['polygon'],lineWidth:number)=>{
      events.push('frame')
      if(state.fault==='outline')polygon.getSource().pop()
      lines.push({primitiveId:'outline',net,layer,lineWidth,polygon});return lines[0]
    }},
    pcb_Document:{save:()=>{
      events.push('save')
      if(state.fault==='unsaved')pads[0].x++
      if(state.fault==='save-switch')state.project='other'
      if(state.fault==='extra')extras.push({})
      if(state.fault==='drop')lines.pop()
      return state.fault!=='failed'
    }}
  }
  if(copy)Object.assign(eda,{pcb_Layer:copy.extra.pcb_Layer,sys_FileManager:copy.extra.sys_FileManager})
  const read=async(code:string)=>structuredClone(await new Function('eda','return (async()=>{'+code+'})()')(eda))
  const baseline=await readPcb(target,read);assert(baseline.ok,JSON.stringify(baseline))
  const request={snapshot:baseline.value,ports:[{ref:'J1',edge:'left' as const}],
    board:{minX:0,maxX:1000,minY:-800,maxY:0,marginMil:35,gapMil:15,maxBypassMm:4,minThermalMm:5}}
  const record=(name:string,_data:unknown)=>{
    events.push(name)
    if(name==='intent-pcb-place'){
      if(state.fault==='log')throw Error('private')
      if(state.fault==='race')pads[0].x++
      if(state.fault==='race-erc')state.fault='erc'
    }
    if(name==='intent-pcb-save'&&state.fault==='race-save')extras.push({})
    if(state.fault==='race-erc-'+name)state.fault='erc'
  }
  return {eda,read,state,request,target,components,schematic,pads,attrs,lines,extras,events,run:()=>placePcb(target,request,{read,record}),
    check:(placed:PlacedBoard)=>readPlacedPcb(target,placed,read),writes:()=>events.filter(e=>/^(move:|save$|frame$)/.test(e))}
}
