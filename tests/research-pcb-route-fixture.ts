import assert from 'node:assert/strict'
import {readRoutedPcb,routePcb,type RoutedBoard} from '../src/agents/research/pcb-route-run.ts'
import {pcbFixture} from './research-pcb-fixture.ts'

export async function routeBoard(given?:Awaited<ReturnType<typeof pcbFixture>>){
  const f=given??await pcbFixture(),{eda,state,events,target,read}=f
  Object.assign(f.request.board,{maxX:350,minY:-400})
  Object.assign(f.request.ports[0],{edge:'bottom',reverse:true})
  const rules={signalMil:7,powerMil:10,groundMil:12,clearanceMil:6,edgeMil:12,viaDiameterMil:24,viaHoleMil:12,stepMil:5}
  const trace={primitiveId:'old',net:'VCC',layer:1,startX:30,startY:30,endX:45,endY:30,lineWidth:10}
  const via={primitiveId:'other',net:'VCC',x:50,y:50,holeDiameter:12,diameter:24,viaType:0,designRuleBlindViaName:'' as string|null}
  const traces:(typeof trace)[]=[],vias:(typeof via)[]=[]
  function created<T extends {primitiveId:string}>(item:T,items:T[],action:string){
    items.push(item);events.push(action)
    if(state.fault==='throw')throw Error('private')
    if(state.fault==='switched')state.active='other'
    if(state.fault==='missing')return undefined
    if(state.fault==='collision')item.primitiveId='outline'
    if(state.fault==='duplicate')item.primitiveId='copy'
    return item
  }
  const save=eda.pcb_Document.save
  Object.assign(eda,{
    pcb_PrimitiveLine:{getAll:()=>traces,create:(net:string,layer:number,startX:number,startY:number,endX:number,endY:number,lineWidth:number)=>{
      if(state.fault==='trimmed')startX++
      if(state.fault==='narrow')lineWidth--
      if(state.fault==='extra')traces.push({...trace})
      const line={primitiveId:'l'+traces.length,net,layer,startX,startY,endX,endY,lineWidth}
      return created(line,traces,'line')
    }},
    pcb_PrimitiveVia:{getAll:()=>vias,create:(net:string,x:number,y:number,holeDiameter:number,diameter:number,viaType:number)=>{
      const v={...via,primitiveId:'v'+vias.length,net,x,y,holeDiameter,diameter,viaType}
      return created(v,vias,'via')
    }},
    pcb_PrimitivePour:{getAll:()=>state.fault==='pour'?[{}]:[]},
    pcb_Drc:{getAllDifferentialPairs:()=>[],check:(...args:boolean[])=>{
      assert.deepEqual(args,[true,false,false]);events.push('drc')
      if(state.fault==='drc-throw')throw Error('private')
      if(state.fault==='drc-number')return 1
      return state.fault!=='drc'&&!(state.fault==='after-drc'&&events.includes('save'))
    }},
    pcb_Document:{...eda.pcb_Document,getRatlines:()=>{
      events.push('rat')
      if(state.fault==='unknown')return {items:[]}
      const more=state.fault==='more',total=state.fault==='total'?1:0
      const items=state.fault==='rat'||state.fault==='after-rat'&&events.includes('save')?[{}]:[]
      return {items,hasMore:more,total,nextCursor:state.fault==='cursor'?'next':undefined}
    },save:()=>{if(state.fault==='lost')traces.pop();return save()}}
  })
  const record=(name:string,_data:unknown)=>{
    events.push(name)
    if(name==='intent-pcb-route'){
      if(state.fault==='log')throw Error('private')
      if(state.fault==='race')traces.push({...trace})
      if(state.fault==='race-erc')state.fault='erc'
    }
    if(name==='intent-pcb-route-save'){
      if(state.fault==='save-race')f.pads[0].x++
      if(state.fault==='save-erc')state.fault='erc'
    }
  }
  return {...f,rules,record,via,trace,traces,vias}
}

export async function routeFixture(){
  const f=await routeBoard(),{events,target,read,record,rules}=f
  const p=await f.run();assert(p.ok,JSON.stringify(p))
  events.length=0
  const placed=p.value
  return {...f,placed,run:()=>routePcb(target,placed,rules,{read,record}),
    check:(saved:RoutedBoard)=>readRoutedPcb(target,saved,read),writes:()=>events.filter(e=>/^(line|via|save|frame|move:.+)$/.test(e))}
}
