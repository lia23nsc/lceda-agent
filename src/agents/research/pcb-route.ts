import {reject,type Gate} from './fact.ts'
import {routeArea,splitBranches,verifyRoutes,type Area,type Copper,type RouteInput,type RoutePlan,type Site,type Trace} from './pcb-route-check.ts'
import {connect,type PlaneReference,type Reservation} from './pcb-route-grid.ts'
import {bridgeReturns} from './pcb-route-bridge.ts'
import type {PourPolicy} from './pcb-pour.ts'
import {pourClearanceMil,signalProjections} from './pcb-return.ts'
import {planStitches} from './pcb-stitch.ts'
import {lineLineDistance,padLineDistance} from '../../kernel/checker/geometry.ts'

export {verifyRoutes,type Trace,type Via,type Copper,type RouteInput,type RoutePlan,type RouteRules} from './pcb-route-check.ts'

type Thermal={pads:Set<string>,corner:number}

// One optional second search. Thermal gaps are planning costs. Only the SDK pour proves coverage.
export function planRoutes(input:RouteInput,ground?:PourPolicy,mode?:'thermal'|PlaneReference):Gate<RoutePlan>{
  const base=search(input,ground,undefined,typeof mode==='object'?mode:undefined)
  if(!base.ok||!ground||mode!=='thermal')return base
  const links=planStitches(input,base.value,ground)
  if(!links.ok)return base
  const area=routeArea(input),{placement}=input,{net,added}=links.value,{minNeckMil}=ground
  const gap=Math.max(area.r.clearanceMil,pourClearanceMil+0.15),corner=minNeckMil/2*(Math.SQRT2-1)
  // Do not displace a tight return via to avoid a thermal relief on the same net.
  const pads=area.pads.filter(p=>p.netName===net&&added.every(v=>Math.hypot(Math.max(0,Math.abs(p.x-v.x)-p.w/2),
    Math.max(0,Math.abs(p.y-v.y)-p.h/2))>=v.diameter/2+gap+area.r.clearanceMil))
  const supplies=new Set(placement.capacitors.map(c=>c.supply))
  function conflicts(route:RoutePlan){
    const relief=new Set<string>(),power=route.lines.filter(t=>supplies.has(t.net)).map(t=>({...t,netName:t.net,layerId:t.layer}))
    let close=0,cross=0
    for(const {projected:p} of signalProjections(area,{...route,placed:{placement}},net,minNeckMil,new Map()))if(p){
      for(const q of pads)if((q.all||q.layerId===p.layerId)&&padLineDistance(q,p)<gap)relief.add(q.num)
      for(const q of power)if(q.layerId===p.layerId){
        const d=lineLineDistance(q,p)
        if(d<gap)cross++;else if(d<gap+corner)close++
      }
    }
    return {relief,cross,close}
  }
  const old=conflicts(base.value)
  if(!old.relief.size&&!old.close)return base
  const next=search(input,ground,{pads:old.relief,corner})
  if(!next.ok||next.value.vias.length>base.value.vias.length)return base
  const risk=conflicts(next.value)
  if(risk.cross>old.cross||risk.relief.size>old.relief.size||risk.relief.size===old.relief.size&&risk.close>=old.close)return base
  return planStitches(input,next.value,ground).ok?next:base
}

/** Prioritise local supply/return pairs, then connect each net with a shortest-edge tree. */
function search(input:RouteInput,ground?:PourPolicy,thermal?:Thermal,plane?:PlaneReference):Gate<RoutePlan>{
  let path='/routes'
  try{
    const area=routeArea(input),{repair,placement}=input
    const keep=(t:{net:string})=>!repair?.nets.includes(t.net)
    const retained:Copper=repair?{lines:repair.prior.lines.filter(keep),vias:repair.prior.vias.filter(keep)}:{lines:[],vias:[]}
    const order=repair?[...repair.nets]:[...area.nets.keys()].sort((a,b)=>area.width(b)-area.width(a))
    const net=placement.capacitors[0].ground,supplies=new Set(placement.capacitors.map(c=>c.supply))
    if(ground){
      if(placement.capacitors.some(c=>c.ground!==net)||!(Number.isFinite(ground.minNeckMil)&&ground.minNeckMil>0&&ground.minNeckMil<=area.r.groundMil))
        return reject('ROUTE_INVALID',path,'proposal','需唯一回流网和有效铜颈')
      // Ground can cross a reference projection. Leave the remaining channels to signals first.
      const rank=(n:string)=>n===net?0:supplies.has(n)?2:1
      order.sort((a,b)=>rank(a)-rank(b))
    }
    const local=placement.capacitors.flatMap(c=>[c.powerPins,c.returnPins]).map(pair=>pair.map(pin=>area.sites.get(pin)!))
    // A failed net gets a second chance ahead of the other movable nets, without touching fixed copper.
    for(let attempt=0;attempt<Math.min(order.length,4);attempt++){
      const copper=structuredClone(retained),group=new Map(area.pads.map(p=>[p,p.num]))
      const add=(a:Site,b:Site,critical:boolean)=>{
        path='/routes/'+a.netName+'/'+a.num+'/'+b.num
        const risk=ground&&!critical&&a.netName!==net?reserve(area,placement,copper,a.netName,!supplies.has(a.netName),ground,thermal):undefined
        const result=connect(area,copper,a,b,critical,risk,plane)
        if(!result)return false
        const x=group.get(a)!,y=group.get(b)!
        for(const [p,n] of group)if(n===x)group.set(p,y)
        copper.lines.push(...result.lines);copper.vias.push(...result.vias)
        return true
      }
      const first=new Map<Site,Site>()
      for(const [a,b] of local)if(order.includes(a.netName)){
        if(!add(first.get(a)??a,b,true))return reject('ROUTE_BLOCKED',path,'proposal','去耦引脚无法在同一面直出，请调整器件布局')
        if(!first.has(a))first.set(a,b)
      }
      const failed=order.find(net=>{
        const sites=area.nets.get(net)!
        const edges=sites.flatMap((a,i)=>sites.slice(i+1).map(b=>({a,b,d:Math.hypot(a.x-b.x,a.y-b.y)}))).sort((a,b)=>a.d-b.d)
        for(const {a,b} of edges)if(group.get(a)!==group.get(b)&&!add(a,b,false))return true
        return false
      })
      if(!failed){
        copper.lines=[...retained.lines,...splitBranches(copper.lines.slice(retained.lines.length))]
        const route=verifyRoutes(input,copper)
        return route.ok&&ground?.maxDetourMil?{...route,value:bridgeReturns(input,area,route.value,ground)}:route
      }
      if(failed===order[0])break
      order.splice(order.indexOf(failed),1);order.unshift(failed)
      // Keep the return network next to the supply on a plane-aware retry.
      if(plane&&supplies.has(failed)&&order.includes(net))order.splice(1,0,...order.splice(order.indexOf(net),1))
    }
    return reject('ROUTE_BLOCKED',path,'proposal','指定板框和间距下未找到通路，请调整布局或重布受阻网络')
  }catch{return reject('ROUTE_INVALID',path,'proposal','需核准的双层布局、线宽、间距、孔径、板框和去耦约束')}
}

// Keep the opposite face free of non-ground copper along signal runs. These obstacles
// live only during one search, so they never enter the electrical netlist or the SDK.
function reserve(area:Area,placement:RouteInput['placement'],c:Copper,net:string,signal:boolean,policy:PourPolicy,thermal?:Thermal):Reservation{
  const ground=placement.capacitors[0].ground
  const pads:Site[]=[],lines:Trace[]=[]
  // The SDK pour has its own clearance. Allow for the measured arc approximation, too.
  const clearanceMil=Math.max(area.r.clearanceMil,pourClearanceMil+0.15)
  const d=clearanceMil-area.r.clearanceMil+(signal?Math.max(0,policy.minNeckMil-area.r.signalMil)/2:0)
  if(signal){
    for(const p of area.pads)if((p.netName!==ground||thermal?.pads.has(p.num))&&(!p.all||p.netName!==net))
      pads.push({...p,w:p.w+2*d,h:p.h+2*d,layerId:p.all?12:3-p.layerId,netName:''})
    for(const l of c.lines)if(l.net!==ground)lines.push({...l,width:l.width+2*d,layer:l.layer===1?2:1,net:''})
  }else{
    const ref={...area,r:{...area.r,clearanceMil}}
    for(const {projected:p} of signalProjections(ref,{...c,placed:{placement}},ground,policy.minNeckMil))if(p)
      lines.push({...p,width:p.width+2*d+2*(thermal?.corner??0),layer:p.layerId as Trace['layer'],net:''})
  }
  return {pads,lines,signal}
}
