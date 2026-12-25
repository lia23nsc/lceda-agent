import assert from 'node:assert/strict'
import {readStackRoutedPcb,routeStackPcb,type StackRoutedBoard,type StackRouteOptions} from '../src/agents/research/pcb-stack-route-run.ts'
import {routeBoard} from './research-pcb-route-fixture.ts'
import {stackPcbFixture} from './research-pcb-stack-seed-fixture.ts'
import {box} from './research-pcb-stack-return-fixture.ts'
import {prepareStackSignals} from '../src/agents/research/pcb-stack-signal-evidence.ts'
import {signalGroupFixture} from './research-pcb-signal-groups-fixture.ts'
import {systemFill} from './research-pcb-stack-fill-fixture.ts'

export async function stackRouteFixture(count:4|6|8=4){
  return routeFixture(await stackPcbFixture(count))
}

export async function stackSystemFixture(gapMil=15){
  const system=signalGroupFixture({},'I2C2','VCC','GND')
  const modules=[['U7','C7','R6'],['U6','C6','R4','R5'],['J6','J9'],['J2','C8']].map((refs,i)=>({id:'M'+i,refs}))
  const land=(x:number,y:number):[number,number,number,number]=>[x/0.0254,y/0.0254,0.5/0.0254,0.3/0.0254]
  const base=await stackPcbFixture(8,{design:system.design,modules,separate:true,lands:{
    U6:[land(-0.7,0.4),land(-0.7,-0.4),land(0.7,-0.4),land(0.7,0.4)],
    U7:[[-80,60],[-80,20],[-80,-20],[-80,-60],[80,-60],[80,-20],[80,20],[80,60]]
  }})
  // Match the reviewed eight-layer process before binding the signal evidence.
  Object.assign(base.seed.input.rules,{signalMil:10,groundMil:10,stepMil:4})
  base.request.board.gapMil=gapMil
  const signals=prepareStackSignals(base.seed,system)
  assert(signals.ok,JSON.stringify(signals.ok?null:signals.issues))
  const f=await routeFixture(base,true)
  f.options.signalEvidence=signals.value.evidence
  return f
}

async function routeFixture(base:Awaited<ReturnType<typeof stackPcbFixture>>,system=false){
  const count=base.current.stack.count,board={...base.request.board},f=await routeBoard(base)
  if(system){Object.assign(base.request.board,board);base.request.ports.length=0}
  const {target,state,events,read,eda,current}=base
  const p=await base.run();assert(p.ok,JSON.stringify(p));const placed=p.value
  events.length=0
  for(const pad of base.pads)Object.assign(pad,{heatWelding:null})
  const createVia=Reflect.get(eda.pcb_PrimitiveVia,'create')
  Object.assign(eda.pcb_PrimitiveVia,{create:(...args:unknown[])=>{
    const result=createVia(...args)
    if(state.fault==='stack-after-via')current.phys.pop()
    if(state.fault==='blind')result.designRuleBlindViaName='1-2'
    return result
  }})
  Object.assign(Reflect.get(eda,'pcb_Drc'),{checkDetailed:()=>{
    events.push('detailed');return {state:'passed',failedItems:0,totalCount:state.fault==='detailed'?1:0,violations:[]}
  }})
  type Poly={getSource:()=>Array<number|string>}
  const pours:{primitiveId:string,net:string,layer:number,complexPolygon:Poly,pourFillMethod:string,preserveSilos:boolean,
    pourName:string,pourPriority:number,lineWidth:number}[]=[]
  const fill=(p:typeof pours[number])=>({primitiveId:p.primitiveId,pourPrimitiveId:p.primitiveId,layer:p.layer,
    pourFills:[{id:'f'+p.layer,fill:true,lineWidth:0,path:{getSourceStrictComplex:()=>{
      if(system&&state.fault!=='stale-fill-size'){
        const rings=systemFill(board,p.net,base.pads,f.vias,
          regions.filter(q=>q.layer===p.layer).map(q=>q.complexPolygon.getSource()),state.fault==='missing-cut-'+p.layer)
        // A small void away from routing distinguishes G6 from the other ground planes.
        if(p.layer===20)rings.push(box(6,-6,10,-10))
        return rings
      }
      const cuts=p.net==='VCC'?[box(8,-28,17,-37),box(7.4,-21.4,12.6,-26.6)]:
        [box(18,-28,27,-37),box(10.4,-21.4,15.6,-26.6)]
      if(state.fault==='missing-cut')cuts.pop()
      if(state.fault==='missing-power-cut'&&p.net==='VCC')cuts.pop()
      return [box(1.6,-38.4,33.4,-1.6),...cuts]
    }}}]})
  const poured:ReturnType<typeof fill>[]=[]
  const regions:{primitiveId:string,layer:number,complexPolygon:Poly,ruleType:number[],regionName:string,lineWidth:number}[]=[]
  Object.assign(eda,{pcb_PrimitiveRegion:{getAll:()=>regions,
    create:(layer:number,complexPolygon:Poly,ruleType:number[],regionName:string,lineWidth:number)=>{
      const region={primitiveId:'region'+regions.length,layer,complexPolygon,ruleType,regionName,lineWidth}
      regions.push(region);events.push('region')
      if(state.fault==='unknown-region')throw Error('region receipt missing')
      return region
    }}})
  Object.assign(eda,{pcb_PrimitivePour:{getAll:()=>pours,create:(net:string,layer:number,complexPolygon:Poly,pourFillMethod:string,
    preserveSilos:boolean,pourName:string,pourPriority:number)=>{
      events.push('pour')
      const p={primitiveId:'p'+layer,net,layer,complexPolygon,pourFillMethod,preserveSilos,pourName,pourPriority,lineWidth:0.2}
      pours.push(p)
      if(state.fault==='unknown-pour')throw Error('private')
      return state.fault==='pour-id'?{primitiveId:'wrong'+layer}:p
    },rebuildCopperRegionsByLayer:(layers:number[])=>{
      assert.deepEqual(layers,Array.from({length:count-2},(_,i)=>15+i));events.push('rebuild');poured.push(...pours.map(fill))
      if(state.fault==='empty')poured[1].pourFills=[]
      if(state.fault==='wrong-layer')poured[0].layer=1
      if(state.fault==='broken')poured[1].pourFills[0].lineWidth=1
      return state.fault==='stale'?[]:poured
    }},pcb_PrimitivePoured:{getAll:()=>poured}})
  const save=eda.pcb_Document.save
  eda.pcb_Document.save=()=>{if(state.fault==='lost-fill')poured[1].pourFills.pop();return save()}
  const options:StackRouteOptions={supplyNets:['VCC'],minNeckMil:6,maxReturnMil:80,maxDetourMil:80}
  const record=(name:string,_data:unknown)=>{
    events.push(name)
    if(name==='intent-stack-route'){
      if(state.fault==='log')throw Error('log')
      if(state.fault==='race')f.traces.push({...f.trace})
      if(state.fault==='race-erc')state.fault='erc'
      if(state.fault==='race-stack')current.phys.pop()
    }
    if(name==='intent-stack-pour'){
      if(state.fault==='log-pour')throw Error('log')
      if(state.fault==='race-pour')f.traces[0].startX++
    }
    if(name==='intent-stack-save'){
      if(state.fault==='log-save')throw Error('log')
      if(state.fault==='race-save')poured[0].pourFills[0].id+='x'
    }
  }
  const io={read,sessionId:'route',record}
  return {...f,...base,placed,options,io,poured,pours,run:()=>routeStackPcb(target,placed,options,io),
    reopen:(saved:StackRoutedBoard)=>readStackRoutedPcb(target,saved,{read,sessionId:'verify'}),
    writes:()=>events.filter(e=>['line','via','region','pour','rebuild','save'].includes(e))}
}
