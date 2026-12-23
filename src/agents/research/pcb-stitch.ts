import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {freeVia,routeArea,routeCoordinate,verifyRoutes,type RouteInput,type RoutePlan,type Via} from './pcb-route-check.ts'
import {copperContact,pieces,type Piece} from './pcb-pour-geometry.ts'
import type {PourObservation,PourPolicy} from './pcb-pour.ts'

export type StitchPlan={net:string,added:Via[],returns:{via:number,distanceMil:number}[]}
type Point={x:number,y:number}
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y)
const eps=1e-7

function contacts(input:RouteInput,route:RoutePlan,net:string){
  const pads=input.placement.snapshot.parts.flatMap(p=>p.pads)
  const ground=[...pads.filter(p=>p.net===net).map(p=>({...p,diameter:Math.min(p.w,p.h)})),
    ...route.vias.flatMap((p,id)=>p.net===net?[{...p,layer:12,id}]:[])]
  const targets=route.vias.flatMap((p,via)=>p.net===net?[]:[{...p,via}])
  return {pads,ground,targets}
}

function distances(targets:(Point & {via:number})[],links:Point[],limit:number){
  return targets.map(p=>{
    const distanceMil=links.reduce((d,q)=>Math.min(d,distance(p,q)),Infinity)
    assert(distanceMil<=limit);return {via:p.via,distanceMil}
  })
}

/** Prospective return distances only. Each index refers to the unmodified route.vias array. */
export function planStitches(input:RouteInput,route:RoutePlan,policy:PourPolicy):Gate<StitchPlan>{
  let path='/pcb/stitches/input'
  try{
    const {minNeckMil:neck,maxReturnMil:limit}=policy
    const {stepMil:step,viaDiameterMil:diameter,viaHoleMil:hole,groundMil}=input.rules
    assert([neck,limit].every(n=>Number.isFinite(n)&&n>eps)&&neck<=groundMil)
    const checked=verifyRoutes(input,route);assert(checked.ok);assert.deepEqual(checked.value,route)
    const area=routeArea(input),{minX,minY}=input.board
    const grounds=new Set(input.placement.capacitors.map(c=>c.ground));assert(grounds.size===1)
    const [net]=grounds,{ground,targets}=contacts(input,route,net),links=ground.filter(p=>p.hole)
    assert(links.every(p=>(p.diameter-p.hole!)/2>=neck))
    const added:Via[]=[],missing=targets.filter(p=>!links.some(q=>distance(p,q)<=limit))
    if(missing.length)assert((diameter-hole)/2>=neck)
    // Empty net disables the normal same-net trace exemption. Even old GND traces stay untouched.
    let pending=missing.map(p=>{
      const options:Via[]=[]
      const left=Math.max(0,Math.ceil((p.x-limit-minX)/step)),bottom=Math.max(0,Math.ceil((p.y-limit-minY)/step))
      for(let i=left;i<area.cols&&minX+i*step<=p.x+limit;i++){
        for(let j=bottom;j<area.rows&&minY+j*step<=p.y+limit;j++){
          const v={x:routeCoordinate(minX+i*step),y:routeCoordinate(minY+j*step),diameter,hole,net:''}
          if(distance(p,v)<=limit&&freeVia(area,route,v))options.push({...v,net})
        }
      }
      return {p,options}
    })
    while(pending.length){
      // Service constrained locations first. Prefer shared returns, then shortest worst-case distance.
      const [{p,options}]=pending.sort((a,b)=>a.options.length-b.options.length)
      path='/pcb/stitches/return/'+p.via
      const [choice]=options.map(v=>{
        const ds=pending.map(q=>distance(v,q.p)).filter(d=>d<=limit)
        return {v,count:ds.length,worst:Math.max(...ds),sum:ds.reduce((a,b)=>a+b,0)}
      }).sort((a,b)=>b.count-a.count||a.worst-b.worst||a.sum-b.sum)
      assert(choice);added.push(choice.v)
      pending=pending.filter(q=>distance(choice.v,q.p)>limit)
      for(const q of pending)q.options=q.options.filter(v=>distance(v,choice.v)>=diameter+input.rules.clearanceMil)
    }
    return {ok:true,value:{net,added,returns:distances(targets,[...links,...added],limit)},warnings:[]}
  }catch{return reject('PCB_STITCH_BLOCKED',path,'proposal','核对已有双层布线、地网、孔环、回流限距及安全落孔位置')}
}

function *groups(copper:Piece[],undrilled:(p:Point)=>boolean){
  const unseen=new Set(copper)
  for(const root of unseen){
    const group=new Set([root]);unseen.delete(root)
    for(const a of group)for(const b of unseen)if(copperContact(a,b,undrilled)){group.add(b);unseen.delete(b)}
    const parts=[...group]
    assert(parts.some(p=>p.solid));yield parts
  }
}

/** After binding observed vias to the plan. Numbers address [...route.vias,...observed], strings are pad IDs. */
export function verifyStitchCopper(input:RouteInput,route:RoutePlan,policy:PourPolicy,observed:Via[],surfaces:Map<1|2,Piece[]>){
  const net=input.placement.capacitors[0].ground,{minNeckMil:neck,maxReturnMil:limit}=policy,r=neck/2
  assert([neck,limit].every(n=>Number.isFinite(n)&&n>eps)&&neck<=input.rules.groundMil)
  const {pads,ground,targets}=contacts(input,route,net),area=routeArea(input)
  const vias=[...route.vias]
  for(const v of observed){
    assert(v.net===net&&v.diameter===area.r.viaDiameterMil&&v.hole===area.r.viaHoleMil&&(v.diameter-v.hole)/2>=neck)
    assert(freeVia(area,{lines:route.lines,vias},{...v,net:''}));vias.push(v)
  }
  const holes=[...vias,...pads.filter(p=>p.hole)]
  const undrilled=(p:Point)=>holes.every(h=>distance(p,h)>=h.hole!/2+r-eps)
  const samples=(p:Point & {diameter:number,hole:number|null})=>{
    const radius=p.diameter/2,hole=(p.hole??0)/2,d=(radius+hole)/2
    const points=Array.from({length:8},(_,i)=>({x:p.x+d*Math.cos(i*Math.PI/4),y:p.y+d*Math.sin(i*Math.PI/4)}))
    if(!hole)points.push(p)
    return points.filter(q=>distance(p,q)+r<=radius+eps&&undrilled(q))
  }
  const stitches=observed.map((v,i)=>({...v,id:route.vias.length+i,layer:12}))
  const sites=[...ground,...stitches].map(p=>({...p,points:samples(p)}))
  const faces=new Map<string|number,number>(),islands:number[][]=[],connected=new Set<number>()
  assert(surfaces.size===2)
  for(const layer of [1,2] as const){
    const copper=surfaces.get(layer);assert(copper?.length)
    const lines=route.lines.filter(l=>l.layer===layer&&l.net===net&&l.width>=neck)
    // Clip the centre and the two outermost paths of a neck-radius disk inside the trace.
    // A small island may cover only one side. Each witness still needs undrilled copper.
    const anchoredToTrace=(p:Piece)=>lines.some(({x1,y1,x2,y2,width})=>{
      const {left,right,bottom,top}=p.bounds,dx=x2-x1,dy=y2-y1
      const shift=(width/2-r)/Math.hypot(dx,dy)
      return (shift?[0,shift,-shift]:[0]).some(k=>{
        const x=x1-dy*k,y=y1+dx*k
        let start=0,end=1
        for(const [a,d,lo,hi] of [[x,dx,left,right],[y,dy,bottom,top]]){
          if(!d){if(a<lo||a>hi)return false;continue}
          start=Math.max(start,((d>0?lo:hi)-a)/d);end=Math.min(end,((d>0?hi:lo)-a)/d)
        }
        return start<=end&&[(start+end)/2,0,0.5,1].some(t=>{
          const q={x:x+t*dx,y:y+t*dy}
          return undrilled(q)&&p.covers(q,r)
        })
      })
    })
    for(const group of groups(copper,undrilled)){
      const covers=(p:Point)=>group.some(a=>a.covers(p))
      let anchored=group.some(anchoredToTrace)
      const through:number[]=[]
      for(const p of sites)if((p.layer===layer||p.layer===12)&&p.points.some(covers)){
        if(p.hole)faces.set(p.id,(faces.get(p.id)??0)|layer)
        if(typeof p.id==='number'&&p.id>=route.vias.length)through.push(p.id)
        else anchored=true
      }
      if(anchored)for(const id of through)connected.add(id)
      else {assert(through.length);islands.push(through)}
    }
  }
  // Only propagate across a plated annulus touching both faces, starting from old routed ground.
  assert(stitches.every(p=>faces.get(p.id)===3))
  for(const id of connected)for(const group of islands)if(group.includes(id))for(const other of group)connected.add(other)
  assert(connected.size===stitches.length)
  const links=sites.filter(p=>faces.get(p.id)===3)
  return targets.map(p=>{
    const [nearest]=links.map(q=>({via:p.via,ground:q.id,distanceMil:distance(p,q)})).sort((a,b)=>a.distanceMil-b.distanceMil)
    assert(nearest?.distanceMil<=limit);return nearest
  })
}

/** The caller binds through-via IDs and pour parents to the measured board and runs verifyGround. */
export function verifyStitches(input:RouteInput,route:RoutePlan,policy:PourPolicy,observed:Via[],
  poured?:PourObservation['poured']):Gate<StitchPlan>{
  let path='/pcb/stitches/poured'
  try{
    assert(poured?.length===2)
    // The SDK can reuse the owner primitive ID for the result of that very pour.
    const ids=poured.flatMap(p=>[...new Set([p.id,p.parent]),...p.fills.map(f=>f.id)])
    assert(ids.every(id=>id.trim())&&new Set(ids).size===ids.length)
    path='/pcb/stitches/observed'
    const planned=planStitches(input,route,policy);if(!planned.ok)return planned
    const sorted=(vs:Via[])=>vs.map(v=>({...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)})).sort((a,b)=>a.x-b.x||a.y-b.y)
    assert.deepEqual(sorted(observed),sorted(planned.value.added))
    path='/pcb/stitches/copper'
    const surfaces=new Map(poured.map(p=>[p.layer,p.fills.flatMap(f=>pieces(f,policy.minNeckMil))]))
    const links=verifyStitchCopper(input,route,policy,observed,surfaces)
    const returns=links.map(({via,distanceMil})=>({via,distanceMil}))
    return {ok:true,value:{...planned.value,returns},warnings:[]}
  }catch{return reject('PCB_STITCH_UNVERIFIED',path,'proposal','核对补孔回读、双面实际地铜、铜颈、孔环和既有接地点')}
}
