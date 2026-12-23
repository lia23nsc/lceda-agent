import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {checkSingleEnded} from './pcb-differential.ts'
import {verifyPlacedBoard,type PlacedBoard} from './pcb-place-run.ts'
import {sensorBody} from './pcb-placement.ts'
import {boundaries,verifyPadConnections,type PourObservation,type PourPolicy} from './pcb-pour.ts'
import {routeCoordinate} from './pcb-route-check.ts'
import {bindLines,ownedIds,type Measurement} from './pcb-route-run.ts'
import type {StackReading} from './pcb-stack-evidence.ts'
import {normalizeStackPour,verifyStackReturn,type StackReturnObservation,type StackReturnReport} from './pcb-stack-return.ts'
import {planStackRoutes,type StackRouteInput,type StackRoutePlan} from './pcb-stack-route-plan.ts'
import {checkStackReading,verifyStackSeed} from './pcb-stack-seed.ts'
import type {StackPlan} from './pcb-stack.ts'
import {checkPcbStack,type PcbTarget} from './pcb-transfer.ts'

export type StackRouteOptions=PourPolicy & {supplyNets:string[]}
export type StackData=Measurement & {observation:Pick<StackReturnObservation,'pours'|'poured'> & {
  regions:(Omit<PourObservation['regions'][number],'layer'> & {layer:number})[],heat:PourObservation['heat']}}
export type RouteIds={lineIds:string[],viaIds:string[],stitchIds:string[]}
export type PourIds={regionIds:string[],pourIds:string[]}
export type StackRoutedBoard={plan:StackPlan,input:StackRouteInput & PourPolicy,placed:PlacedBoard,
  reading:StackReading,raw:StackData,ids:RouteIds & PourIds,observed:StackReturnObservation,report:StackReturnReport,
  drc:true,complete:true,ratlines:0}

export function routeRequest(target:PcbTarget,placed:PlacedBoard,options:StackRouteOptions){
  const seed=checkPcbStack(target);assert(seed)
  const verified=verifyStackSeed(seed);assert(verified.ok&&checkSingleEnded(target.input.design.compiled).ok)
  const {supplyNets,maxReturnMil,minNeckMil,maxDetourMil=0}=options
  assert(Number.isFinite(maxDetourMil)&&maxDetourMil>=0&&maxDetourMil<=maxReturnMil)
  const input={placement:placed.placement,board:placed.request.board,differentialPairs:[],supplyNets,maxReturnMil,minNeckMil,maxDetourMil}
  return {plan:verified.value.plan,input}
}

/** The two buried references exclude the sensor body even when its lands are only on top. */
export function planeIntent(plan:StackPlan,input:StackRouteInput){
  const {minX,minY,maxX,maxY}=input.board,{edgeMil:d,signalMil}=plan.rules
  const box=(x:number,y:number,u:number,v:number)=>[x,y,'L',u,y,u,v,x,v,x,y]
  const source=box(minX+d,minY+d,maxX-d,maxY-d)
  const pours=plan.copper.filter(c=>c.role==='ground').map(({layerId:layer,net})=>({name:'return-'+layer,
    layer,net:net!,source,fillMethod:'solid',priority:0,preserveSilos:false,lineWidth:Math.max(signalMil,input.minNeckMil)}))
  const {snapshot,thermal}=input.placement
  const regions=[...new Set(thermal.map(t=>t.sensor))].flatMap(ref=>{
    const {x,y,w,h}=sensorBody(snapshot.parts.find(p=>p.ref===ref)!)
    return pours.map(({layer})=>({layer,name:'keep-'+ref+'-'+layer,lineWidth:signalMil,rules:[7],source:box(x-w/2,y-h/2,x+w/2,y+h/2)}))
  })
  assert(pours.length===2)
  return {pours,regions}
}

function unique(ids:string[]){assert(ids.every(id=>typeof id==='string'&&id.trim())&&new Set(ids).size===ids.length)}

/** Line edits may replace or reverse an edge when the SDK adds a junction. Via IDs may never change. */
export function bindStackCopper(placed:PlacedBoard,expected:StackRoutePlan,data:StackData,ids:RouteIds){
  const {route,stitches,geometry:{copperOrder}}=expected,{copper}=data
  const known=[...ownedIds(placed),...ids.viaIds,...ids.stitchIds]
  unique([...known,...ids.lineIds]);assert(ids.lineIds.length===route.lines.length)
  const edges=bindLines(route.lines,copper.lines)
  const lines=route.lines.map((l,i)=>({...l,id:edges[i].id}))
  unique([...known,...lines.map(l=>l.id)])
  const holes=new Map(copper.vias.map(v=>[v.id,v]));assert(holes.size===copper.vias.length)
  const through=(wanted:StackRoutePlan['stitches'],keys:string[])=>{
    assert(keys.length===wanted.length)
    return keys.map((id,i)=>{
      const v=holes.get(id);assert(v&&holes.delete(id)&&v.type===0&&v.blind==='')
      const actual={x:routeCoordinate(v.x),y:routeCoordinate(v.y),diameter:v.diameter,hole:v.hole,net:v.net,copperSpan:[...copperOrder]}
      assert.deepEqual(actual,wanted[i])
      return {...actual,id,type:v.type,blind:v.blind}
    })
  }
  const result={lines,vias:through(route.vias,ids.viaIds),stitches:through(stitches,ids.stitchIds)}
  assert(!holes.size);return result
}

export function inspectStackPour(plan:StackPlan,input:StackRouteInput,placed:PlacedBoard,expected:StackRoutePlan,
  raw:StackData,ids:RouteIds & PourIds){
  const {pours,poured,regions,heat}=raw.observation,intent=planeIntent(plan,input)
  assert.deepEqual(boundaries(intent.pours,pours),ids.pourIds)
  assert.deepEqual(boundaries(intent.regions,regions),ids.regionIds)
  verifyPadConnections({placed},expected.geometry.ground,heat)
  const copper=bindStackCopper(placed,expected,raw,ids)
  assert.deepEqual(copper.lines.map(l=>l.id),ids.lineIds)
  unique([...ownedIds(placed),...copper.lines,...copper.vias,...copper.stitches,...pours,...regions,
    ...poured.flatMap(p=>p.fills)].map(p=>typeof p==='string'?p:p.id))
  return normalizeStackPour(plan,input,{...copper,pours,poured})
}

/** Rebuild the proof from retained SDK values. Live source and session provenance remain the owner's responsibility. */
export function verifyStackRoutedBoard(target:PcbTarget,board:StackRoutedBoard):Gate<StackRoutedBoard>{
  try{
    const {reading,placed,raw,ids,drc,complete,ratlines}=board
    assert(drc===true&&ratlines===0&&complete===true)
    const {plan,input}=routeRequest(target,placed,board.input)
    assert.deepEqual(plan,board.plan);assert.deepEqual(input,board.input)
    assert.deepEqual(checkStackReading(target.stack!,reading.sessionId,reading),reading)
    const {wiring}=target.input.design.compiled
    const nets=new Map(wiring.nets.flatMap(n=>n.pins.map(p=>[p,n.name] as const)))
    for(const pin of wiring.unused)nets.set(pin,'')
    assert.deepEqual(verifyPlacedBoard(target,placed.request,{ids:new Map(Object.entries(target.uniqueIds)),nets},raw.board),placed)
    const result=planStackRoutes(plan,input);if(!result.ok)return result
    const observed=inspectStackPour(plan,input,placed,result.value,raw,ids)
    assert.deepEqual(observed,board.observed)
    const report=verifyStackReturn(plan,input,observed);if(!report.ok)return report
    assert.deepEqual(report.value,board.report)
    return {ok:true,value:board,warnings:report.warnings}
  }catch{return reject('STACK_ROUTE_UNVERIFIED','/stack/route/proof','operator','核对四层工程、布局、原始实测、走线、地铜及回流报告')}
}
