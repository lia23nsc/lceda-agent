import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {requiresPairRouting} from './pcb-differential.ts'
import {planRoutes,verifyRoutes,type RouteInput,type RoutePlan,type Via} from './pcb-route.ts'
import {freeVia,routeArea,routeCoordinate} from './pcb-route-check.ts'
import {planStitches} from './pcb-stitch.ts'
import {stackRouting,verifyStackRouting,type GeometryReport} from './pcb-stack-routing.ts'
import type {StackPlan} from './pcb-stack.ts'

export type StackRouteInput=Pick<RouteInput,'placement'|'board'> & {
  supplyNets:string[],differentialPairs:unknown[],maxReturnMil:number,minNeckMil:number
}
type Through=Via & {copperSpan:number[]}
export type StackRoutePlan={route:Omit<RoutePlan,'vias'> & {vias:Through[]},stitches:Through[],geometry:GeometryReport}

// A plated connector pin can change reference planes without a separate routing via.
function headerReturns(input:RouteInput,route:RoutePlan,added:Via[],ground:string,limit:number,neck:number){
  const area=routeArea(input),{stepMil:step,viaDiameterMil:diameter,viaHoleMil:hole}=area.r
  const pins=area.pads.filter(p=>p.layerId===12),vias=[...route.vias,...added]
  const links=[...pins.filter(p=>p.netName===ground),...vias.filter(v=>v.net===ground)]
  for(const p of pins){
    const distance=(q:{x:number,y:number})=>Math.hypot(p.x-q.x,p.y-q.y)
    if(!p.netName||p.netName===ground||links.some(v=>distance(v)<=limit))continue
    const touches=(x:number,y:number)=>routeCoordinate(x)===routeCoordinate(p.x)&&routeCoordinate(y)===routeCoordinate(p.y)
    const faces=new Set(route.lines.filter(l=>l.net===p.netName&&(touches(l.x1,l.y1)||touches(l.x2,l.y2))).map(l=>l.layer))
    if(faces.size<2)continue
    if((diameter-hole)/2<neck)return false
    let best:Via|undefined
    const {minX,minY}=area.b
    for(let i=Math.max(0,Math.ceil((p.x-limit-minX)/step));i<area.cols&&minX+i*step<=p.x+limit;i++){
      for(let j=Math.max(0,Math.ceil((p.y-limit-minY)/step));j<area.rows&&minY+j*step<=p.y+limit;j++){
        const v={net:'',diameter,hole,x:routeCoordinate(minX+i*step),y:routeCoordinate(minY+j*step)}
        if(distance(v)<=limit&&(!best||distance(v)<distance(best))&&freeVia(area,{lines:route.lines,vias},v))best={...v,net:ground}
      }
    }
    if(!best)return false
    links.push(best);added.push(best);vias.push(best)
  }
  return true
}

/** Geometry-only four-layer candidate. The caller binds the real stack and layout
 * to one PCB and verifies the actual inner copper after filling and reopening. */
export function planStackRoutes(plan:StackPlan,input:StackRouteInput):Gate<StackRoutePlan>{
  const map=stackRouting(plan);if(!map.ok)return map
  const {copperOrder,signalLayers,ground}=map.value
  let path='/stack/layers'
  try{
    const {placement,board,supplyNets,differentialPairs,maxReturnMil,minNeckMil}=input,{snapshot,capacitors}=placement
    assert(copperOrder.length===4&&signalLayers.length===2&&plan.copper.slice(1,-1).every(c=>c.role==='ground'))
    assert.deepEqual(snapshot.layers,{layerCount:4,activeCopper:[...copperOrder].sort((a,b)=>a-b),copperOrder,issue:null})
    const pads=snapshot.parts.flatMap(p=>p.pads)
    if(!Array.isArray(differentialPairs))return reject('DIFFERENTIAL_UNVERIFIED','/pairs','operator','缺少差分登记回读')
    if(differentialPairs.length||requiresPairRouting(pads.map(p=>p.net)))
      return reject('DIFFERENTIAL_REQUIRED','/pairs','research','需先核对差分配对、阻抗及偏斜')
    path='/stack/supplyNets'
    assert(capacitors.length&&capacitors.every(c=>c.ground===ground))
    assert(Array.isArray(supplyNets)&&supplyNets.length===new Set(supplyNets).size)
    assert.deepEqual(new Set(supplyNets),new Set(capacitors.map(c=>c.supply)))
    path='/stack/return'
    assert([maxReturnMil,minNeckMil].every(n=>Number.isFinite(n)&&n>0)&&minNeckMil<=plan.rules.groundMil)
    const {via,finish,...rules}=plan.rules
    // Project only the two routing faces into the existing grid. This private
    // view never leaves the solver or replaces any part of the input evidence.
    const faces=signalLayers.map(c=>c.layerId)
    const surface:RouteInput={board,rules,placement:{...placement,snapshot:{...snapshot,
      layers:{layerCount:faces.length,copperOrder:faces,activeCopper:faces,issue:null}}}}
    const through=(v:Via):Through=>({...v,copperSpan:[...copperOrder]})
    const half=rules.stepMil/2
    let failure:Gate<never>|undefined
    for(const [x,y] of [[0,0],[0,half],[half,0],[half,half]]){
      // Shift the grid origin inward, then verify against the original board.
      const result=planRoutes({...surface,board:{...board,minX:board.minX+x,minY:board.minY+y}})
      if(!result.ok){failure??=result;continue}
      const checked=verifyRoutes(surface,result.value)
      if(!checked.ok){failure=checked;continue}
      const route=checked.value,links=planStitches(surface,route,{maxReturnMil,minNeckMil})
      if(!links.ok){failure=links;continue}
      const {added}=links.value
      if(!headerReturns(surface,route,added,ground,maxReturnMil,minNeckMil)){
        failure=reject('STACK_RETURN',path,'proposal','换面的通孔焊盘附近无法安全补地孔');continue
      }
      const vias=route.vias.map(through),stitches=added.map(through)
      const g=verifyStackRouting(plan,{lines:route.lines,pads,vias:[...vias,...stitches],maxReturnMil,supplyNets,differentialPairs})
      if(!g.ok){failure=g;continue}
      return {ok:true,value:{route:{...route,vias},stitches,geometry:g.value},warnings:g.warnings}
    }
    return failure!
  }catch{return reject('STACK_ROUTE_INPUT',path,'proposal','需经核定的四层双地结构、匹配的实测层序、供电分组和回流规则')}
}
