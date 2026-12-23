import type {StackInput} from '../src/agents/research/pcb-stack.ts'
import {pcbFixture} from './research-pcb-fixture.ts'

export async function stackPcbFixture(){
  const copy=seedFixture(),f=await pcbFixture(copy)
  const binding=Object.assign(f.target.binding,{pcbUuid:copy.seed.target.pcbUuid})
  return {...copy,...f,target:Object.assign(f.target,{stack:copy.seed,binding})}
}

export function seedFixture(){
  const input:StackInput={profile:'JLC04161H-7628',ground:'GND',roles:[{kind:'signal',reference:2},{kind:'ground'},
    {kind:'ground'},{kind:'signal',reference:3}],rules:{signalMil:7,powerMil:10,groundMil:12,clearanceMil:6,edgeMil:12,
    viaHoleMil:12,viaDiameterMil:24,stepMil:5,via:'through',finish:'ENIG'}}
  const target={projectId:'a'.repeat(32),pcbUuid:'b'.repeat(16),schematicUuid:'c'.repeat(16),pageUuid:'d'.repeat(16)}
  const name='stack-copy-1234abcd',team='example-team'
  const rows=[1,361,15,362,16,363,2].map((layerId,i)=>({layerId,zIndex:1000+i,kind:i%2?'dielectric':'copper',
    layerType:i%2?'SUBSTRATE':i===0?'TOP':i===6?'BOTTOM':'SIGNAL',material:i%2?i===3?'Core':'PP 7628':null,
    thickness:[1.378,8.283,0.598,41.929,0.598,8.283,1.378][i],permittivity:i%2?i===3?4.6:4.4:0,lossTangent:0,isKeepIsland:true}))
  const stack={count:4,layers:[1,15,16,2].map(id=>({id,type:'SIGNAL',layerStatus:1})),
    stackup:{unit:'mil',layers:rows,totalThickness:rows.reduce((n,r)=>n+r.thickness,0)}}
  const phys=rows.map(({layerId,kind,layerType,...body},ticket)=>JSON.stringify({type:'LAYER_PHYS',ticket,
    id:JSON.stringify(['LAYER_PHYS',layerId])})+'||'+JSON.stringify(body)+'|')
  const saved={projectId:target.projectId,pcbUuid:target.pcbUuid,sessionId:'saved',stack,phys}
  const seed={input,target,name,team,saved,reopened:{...structuredClone(saved),sessionId:'reopened'}}
  const current=structuredClone({stack,phys}),owner={uuid:target.projectId,friendlyName:name,teamUuid:team}
  const head={docType:'PCB',client:'test',uuid:target.pcbUuid,updateTime:1,version:'1'}
  const extra={...Object.fromEntries(['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component',
    'Pad','String','Object','Image','Dimension','Attribute'].map(k=>['pcb_Primitive'+k,{getAll:()=>[]} ])),
    pcb_Layer:{getTheNumberOfCopperLayers:()=>current.stack.count,getAllLayers:()=>current.stack.layers,
      getStackup:()=>current.stack.stackup},
    sys_FileManager:{getDocumentSource:()=>['{"type":"DOCHEAD"}||'+JSON.stringify(head)+'|',...current.phys,''].join('\r\n')}}
  return {seed,current,owner,head,extra}
}
