import assert from 'node:assert/strict'
import {pourGround,readGroundedPcb} from '../src/agents/research/pcb-pour-run.ts'
import type {GroundedBoard} from '../src/agents/research/pcb-pour.ts'
import {routeFixture} from './research-pcb-route-fixture.ts'

export const rect=(x:number,y:number,u:number,v:number)=>[x,y,'L',u,y,u,v,x,v,x,y]

export async function pourFixture(fill=rect(20,-383,160,-293),sdk=false){
  const f=await routeFixture(),{state,eda,events,read,target}=f,r=await f.run();assert(r.ok)
  const board=r.value,policy={minNeckMil:4,maxReturnMil:90}
  events.length=0
  type Poly={getSource:()=>Array<number|string>}
  const pours:{primitiveId:string,net:string,layer:number,complexPolygon:Poly,pourFillMethod:string,preserveSilos:boolean,
    pourName:string,pourPriority:number,lineWidth:number}[]=[]
  const make=(p:typeof pours[number])=>({primitiveId:sdk?p.primitiveId:'copper'+p.layer,pourPrimitiveId:p.primitiveId,layer:p.layer,
    pourFills:[0,sdk?1:8].map(lineWidth=>({id:'f'+p.layer+'-'+lineWidth,fill:!lineWidth,lineWidth,
      path:{getSourceStrictComplex:()=>sdk?lineWidth?[[12.5,-32.5,'L',9,-32.5]]:
        [rect(1.6,-38.4,33.4,-1.6),rect(10,-16.5,27.8,-37.5)]:[[...fill]]}}))})
  const poured:ReturnType<typeof make>[]=[]
  for(const p of f.pads)Object.assign(p,{heatWelding:null})
  Object.assign(Reflect.get(eda,'pcb_Drc'),{checkDetailed:()=>({state:'passed',failedItems:0,totalCount:state.fault==='detailed'?1:0,violations:[]})})
  Object.assign(eda,{pcb_PrimitivePour:{getAll:()=>pours,create:(net:string,layer:number,complexPolygon:Poly,pourFillMethod:string,
    preserveSilos:boolean,pourName:string,pourPriority:number,lineWidth:number)=>{
      events.push('pour');const p={primitiveId:'p'+layer,net,layer,complexPolygon,pourFillMethod,preserveSilos,pourName,pourPriority,lineWidth}
      if(sdk){
        const [x,y,,u,,,v]=complexPolygon.getSource()
        p.complexPolygon={getSource:()=>[x,y,'L',x,v,u,v,u,y,x,y]};p.lineWidth=0.2;p.pourName=pourName.toUpperCase()
      }
      pours.push(p)
      if(state.fault==='unknown-pour')throw Error('private')
      if(state.fault==='switched')state.active='other'
      return state.fault==='wrong-id'?{primitiveId:'foreign'+layer}:p
    },rebuildCopperRegionsByLayer:(layers:number[])=>{
      assert.deepEqual(layers,[1,2]);events.push('rebuild');poured.push(...pours.map(make))
      if(state.fault==='empty')poured[1].pourFills=[]
      return state.fault==='stale'?[]:poured
    }},pcb_PrimitivePoured:{getAll:()=>poured}})
  const save=eda.pcb_Document.save
  eda.pcb_Document.save=()=>{if(state.fault==='lost-fill')poured[1].pourFills.pop();return save()}
  const record=(name:string,_:unknown)=>{
    events.push(name)
    if(name==='intent-pcb-pour'){
      if(state.fault==='log')throw Error('private')
      if(state.fault==='race')f.traces[0].startX++
    }
    if(name==='intent-pcb-pour-save'&&state.fault==='save-race')poured[0].pourFills[0].id+='other'
  }
  return {...f,board,policy,pours,poured,record,runPour:()=>pourGround(target,board,policy,{read,record}),
    reopen:(saved:GroundedBoard)=>readGroundedPcb(target,saved,read),writes:()=>events.filter(e=>['via','pour','rebuild','save'].includes(e))}
}
