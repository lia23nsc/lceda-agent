import {lineLineDistance,padLineDistance,pointSegmentDistance,type GeomLine} from '../../kernel/checker/geometry.ts'
import type {PourPolicy} from './pcb-pour.ts'
import {pourClearanceMil,projectionRuns,signalProjections,witnessReturn} from './pcb-return.ts'
import {verifyRoutes,type Area,type Copper,type RouteInput,type RoutePlan,type Trace} from './pcb-route-check.ts'
import {planStitches} from './pcb-stitch.ts'

type Point={x:number,y:number}
const mid=(a:Point,b:Point)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2})
const geom=(t:Trace)=>({...t,layerId:t.layer,netName:t.net})
function elbow(a:Point,b:Point){
  const x=b.x-a.x,y=b.y-a.y,d=Math.min(Math.abs(x),Math.abs(y))
  return {x:b.x-Math.sign(x)*d,y:b.y-Math.sign(y)*d}
}

// The SDK coalesces straight continuations. Only the two former bends at
// the bridge ends may have become redundant. Preserve every electrical node.
function joinBridge(area:Area,t:Trace,c:Copper){
  for(const [x,y] of [[t.x1,t.y1],[t.x2,t.y2]]){
    if(c.vias.some(v=>v.x===x&&v.y===y)||area.pads.some(p=>(p.all||p.layerId===t.layer)&&p.x===x&&p.y===y))continue
    const ends=c.lines.filter(l=>l.layer===t.layer&&(l.x1===x&&l.y1===y||l.x2===x&&l.y2===y))
    if(ends.length!==2||ends.some(l=>l.net!==t.net||l.width!==t.width))continue
    const [a,b]=ends.map(l=>l.x1===x&&l.y1===y?{x:l.x2,y:l.y2}:{x:l.x1,y:l.y1})
    const dx=a.x-x,dy=a.y-y,u=b.x-x,v=b.y-y
    if(dx*v!==dy*u||dx*u+dy*v>=0)continue
    c.lines[c.lines.indexOf(ends[0])]={...t,x1:a.x,y1:a.y,x2:b.x,y2:b.y}
    c.lines.splice(c.lines.indexOf(ends[1]),1)
  }
}

// Move the crossing to the middle of the signal run. End one leg of the power
// trace near it so the return path can go around that via on the reference face.
function* bridges(area:Area,t:Trace,s:GeomLine){
  const {stepMil:step,viaDiameterMil:diameter,viaHoleMil:hole}=area.r
  const x=s.y1-s.y2,y=s.x2-s.x1,d=Math.hypot(x,y)
  const centre=mid({x:s.x1,y:s.y1},{x:s.x2,y:s.y2})
  const radius=(diameter+s.width)/2+Math.max(area.r.clearanceMil,pourClearanceMil)+0.15
  const scale=Math.max(Math.abs(x),Math.abs(y)),distance=step*Math.ceil(radius*scale/d/step)
  const side=(p:Point)=>(p.x-centre.x)*x+(p.y-centre.y)*y
  for(const reverse of [false,true]){
    const a=reverse?{x:t.x2,y:t.y2}:{x:t.x1,y:t.y1},b=reverse?{x:t.x1,y:t.y1}:{x:t.x2,y:t.y2}
    if(side(a)*side(b)>=0)continue
    const offset=Math.sign(side(a))*distance/scale
    const near={x:centre.x+x*offset,y:centre.y+y*offset},far={x:centre.x-x*offset,y:centre.y-y*offset}
    const bend=elbow(a,near),entry=mid(a,bend),pts=[a,entry,bend,near,far,elbow(b,far),b]
    const lines:Trace[]=[]
    for(const [k,p] of pts.slice(1).entries()){
      const q=pts[k]
      if(p.x!==q.x||p.y!==q.y)lines.push({...t,x1:q.x,y1:q.y,x2:p.x,y2:p.y,layer:k===1||k===2?t.layer===1?2:1:t.layer})
    }
    yield {lines,vias:[entry,near].map(p=>({...p,net:t.net,diameter,hole}))}
  }
}

// This is only a feasibility estimate. The actual pour, drill and connectivity
// evidence is checked separately after the SDK has created real copper.
export function bridgeReturns(input:RouteInput,area:Area,route:RoutePlan,policy:PourPolicy){
  const budget=policy.maxDetourMil??0
  if(!(budget>0&&budget<=policy.maxReturnMil))return route
  const {placement}=input,ground=placement.capacitors[0].ground,power=new Set(placement.capacitors.map(c=>c.supply))
  const board={...route,placed:{placement}},gap=Math.max(area.r.clearanceMil,pourClearanceMil)+0.15
  const runs=[...projectionRuns(board,signalProjections(area,board,ground,policy.minNeckMil,new Map()))]
  const hits=(p:GeomLine,t:Trace)=>t.layer===p.layerId&&t.net!==ground&&lineLineDistance(p,geom(t))<gap
  const clear=(p:GeomLine,c:Copper)=>!c.lines.some(t=>hits(p,t))&&!c.vias.some(v=>v.net!==ground&&
    pointSegmentDistance(v.x,v.y,p.x1,p.y1,p.x2,p.y2)<(v.diameter+p.width)/2+gap)
  const holes=placement.snapshot.parts.flatMap(p=>p.pads.flatMap(a=>a.hole?[{x:a.x,y:a.y,hole:a.hole}]:[]))
  for(const {projected:s} of runs)for(const t of route.lines){
    if(!power.has(t.net)||input.repair&&!input.repair.nets.includes(t.net)||!hits(s,t))continue
    // The local repair is deliberately bounded to a single isolated crossing.
    for(const change of bridges(area,t,s)){
      if(runs.some(({projected:p})=>p!==s&&!clear(p,change)))continue
      const lines=route.lines.flatMap(l=>l===t?change.lines:[l]),vias=[...route.vias,...change.vias]
      joinBridge(area,t,{lines,vias})
      const checked=verifyRoutes(input,{lines,vias})
      if(!checked.ok)continue
      const projects=(p:GeomLine)=>clear(p,checked.value)&&area.inside(p.x1,p.y1,p.width/2)&&area.inside(p.x2,p.y2,p.width/2)&&
        area.pads.every(q=>q.netName===ground||!q.all&&q.layerId!==p.layerId||padLineDistance(q,p)>=gap)&&
        area.bodies.every(q=>padLineDistance(q,p)>=gap)
      const surfaces=new Map([[s.layerId,[{solid:true,projects}]]])
      if(!witnessReturn(s,surfaces,[...holes,...vias],budget))continue
      const links=planStitches(input,checked.value,policy)
      if(links.ok&&witnessReturn(s,surfaces,[...holes,...vias,...links.value.added],budget))return checked.value
    }
    return route
  }
  return route
}
