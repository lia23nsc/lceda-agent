import {planStack,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {pcbFixture} from './research-pcb-fixture.ts'

export async function stackPcbFixture(n:4|6|8=4,source?:Parameters<typeof pcbFixture>[2]){
  const copy=seedFixture(n),f=await pcbFixture(copy,false,source)
  const binding=Object.assign(f.target.binding,{pcbUuid:copy.seed.target.pcbUuid})
  return {...copy,...f,target:Object.assign(f.target,{stack:copy.seed,binding})}
}

export function seedFixture(n:4|6|8=4){
  const middle:StackInput['roles']=n===4?[]:n===6?[{kind:'power',net:'VCC'},{kind:'power',net:'VCC'}]:
    [{kind:'power',net:'VCC'},{kind:'ground'},{kind:'ground'},{kind:'power',net:'VCC'}]
  const input:StackInput={profile:n===4?'JLC04161H-7628':n===6?'JLC06161H-3313':'JLC08161H-7628',ground:'GND',roles:[{kind:'signal',reference:2},{kind:'ground'},
    ...middle,{kind:'ground'},{kind:'signal',reference:n-1}],rules:{signalMil:7,powerMil:10,groundMil:12,clearanceMil:6,edgeMil:12,
    viaHoleMil:12,viaDiameterMil:24,stepMil:5,via:'through',finish:'ENIG'}}
  const target={projectId:'a'.repeat(32),pcbUuid:'b'.repeat(16),schematicUuid:'c'.repeat(16),pageUuid:'d'.repeat(16)}
  const name='stack-copy-1234abcd',team='example-team'
  const plan=planStack(input);if(!plan.ok)throw Error('fixture')
  const {copper,dielectrics}=plan.value
  const rows=Array.from({length:2*n-1},(_,i)=>{
    const index=Math.floor(i/2),d=i%2?dielectrics[index]:undefined,c=copper[index]
    return {layerId:d?361+index:c.layerId,zIndex:1000+i,kind:d?'dielectric':'copper',
      layerType:d?'SUBSTRATE':i===0?'TOP':i===2*n-2?'BOTTOM':'SIGNAL',material:d?.material??null,
      thickness:Number(((d??c).mm/0.0254).toFixed(3)),permittivity:d?.dk??0,lossTangent:0,isKeepIsland:true}
  })
  const stack={count:Number(n),layers:copper.map(({layerId:id})=>({id,type:'SIGNAL',layerStatus:1})),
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
