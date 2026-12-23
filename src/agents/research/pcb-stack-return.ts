import assert from 'node:assert/strict'
import {mm2mil} from '../../kernel/checker/geometry.ts'
import {reject,type Gate} from './fact.ts'
import type {PourObservation} from './pcb-pour.ts'
import {copperContact,pieces,type Piece} from './pcb-pour-geometry.ts'
import {pourClearanceMil,projectionRuns,signalProjections,witnessReturn,type ReturnWitness} from './pcb-return.ts'
import {freeVia,routeArea,routeCoordinate,verifyRoutes,type Area,type Trace,type Via} from './pcb-route-check.ts'
import type {StackRouteInput} from './pcb-stack-route-plan.ts'
import {stackRouting,verifyStackRouting} from './pcb-stack-routing.ts'
import type {StackPlan} from './pcb-stack.ts'
import type {PcbPad} from './pcb-transfer.ts'

type Through=Via & {id:string,type:number,blind:string,copperSpan:number[]}
type OnLayer<T>=Omit<T,'layer'> & {layer:number}
export type StackReturnObservation={
  lines:(Trace & {id:string})[],vias:Through[],stitches:Through[],
  pours:OnLayer<PourObservation['pours'][number]>[],poured:OnLayer<PourObservation['poured'][number]>[]
}
export type StackReturnReport={net:string,minNeckMil:number,
  planes:{layer:number,solids:number,strokes:number,signals:number,excluded:number,groundIds:string[]}[],
  returns:{via:string,ground:string,distanceMil:number}[],
  detours:(ReturnWitness & {lines:string[],layer:number,width:number})[]}
type Point={x:number,y:number}
type Hole=Point & {hole:number}
const eps=1e-7
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y)

// An SDK solid's measured line width comes from the artwork, not its display
// outline. Its four expanded bounds must recover the requested rectangle.
function readPlane({board:b,minNeckMil:neck}:StackRouteInput,{pours,poured}:StackReturnObservation,
  layer:number,net:string,d:number,sdk:boolean){
  const owner=pours.find(p=>p.layer===layer),child=poured.find(p=>p.layer===layer)
  assert(owner&&owner.net===net&&owner.fillMethod==='solid'&&owner.preserveSilos===false&&child&&child.parent===owner.id)
  assert(sdk?child.id===child.parent&&owner.lineWidth===0.2:child.id!==child.parent)
  for(const f of child.fills)assert(sdk?f.lineWidth===(f.fill?8:10):!f.fill||f.lineWidth===0)
  const copper=child.fills.flatMap(f=>pieces(f,neck)),solids=copper.filter(p=>p.solid)
  const x=b.minX+d,y=b.minY+d,u=b.maxX-d,v=b.maxY-d
  const forward=[x,y,'L',u,y,u,v,x,v,x,y],reverse=[x,y,'L',x,v,u,v,u,y,x,y]
  assert.deepEqual(owner.source,owner.source[3]===x?reverse:forward)
  assert(owner.priority===0&&solids.length)
  for(const {bounds:q} of copper)assert(q.left>=x-eps&&q.right<=u+eps&&q.bottom>=y-eps&&q.top<=v+eps)
  if(sdk)for(const [key,limit] of [['left',x],['right',u],['bottom',y],['top',v]] as const)
    assert(solids.some(p=>Math.abs(p.bounds[key]-limit)<eps))
  return {copper,solids}
}

/** SDK fill coordinates use 10 mil units, while pour sources, pads and vias
 * are in mil. Use each plane's full inset as a scale witness, even on a direct
 * connection without spokes. The host still verifies the Gerber apertures. */
export function normalizeStackPour(plan:StackPlan,input:StackRouteInput,raw:StackReturnObservation):StackReturnObservation{
  const map=stackRouting(plan);assert(map.ok)
  const {signalLayers,copperOrder,ground}=map.value,o=structuredClone(raw),{snapshot}=input.placement
  assert(copperOrder.length===4&&signalLayers.length===2&&o.poured.length===2&&o.pours.length===2)
  assert.deepEqual(snapshot.layers.copperOrder,copperOrder)
  const pads=snapshot.parts.flatMap(p=>p.pads.filter(q=>q.layer===12&&q.hole&&q.plated))
  const anchors=[...pads,...o.vias,...o.stitches].filter(p=>p.net===ground)
  for(const p of o.poured)for(const f of p.fills){
    assert(f.lineWidth===(f.fill?0:1))
    f.lineWidth=f.fill?8:10
    f.path=f.path.map(path=>path.map((n,i)=>typeof n==='number'&&path[i-1]!=='ARC'?n*10:n))
    if(!f.fill)for(const [x,y] of f.path)assert(typeof x==='number'&&typeof y==='number'&&
      anchors.some(a=>Math.hypot(a.x-x,a.y-y)<eps))
  }
  for(const {referenceId} of signalLayers)readPlane(input,o,referenceId,ground,plan.rules.edgeMil,true)
  return o
}

// Inner planes only see plated barrels and excluded bodies. Surface pads and
// tracks cannot supply copper or clearance on a buried reference layer.
function clearPlane(area:Area & {through:ReadonlyMap<string,PcbPad>},plan:StackPlan,net:string,vias:Through[],p:Piece,gap:number){
  const {limits}=plan
  const clear=(q:Point,width:number,d:number)=>p.clearLine({x1:q.x,y1:q.y,x2:q.x,y2:q.y,layerId:12,netName:'',width},d-eps)
  assert(area.bodies.every(b=>p.clearPad(b,eps)))
  for(const v of vias)if(v.net!==net)assert(clear(v,v.diameter,gap)&&clear(v,v.hole,mm2mil(limits.viaToCopperMm)))
  for(const s of area.pads)if(s.all&&s.netName!==net){
    const a=area.through.get(s.num)
    if(!a){assert(p.clearPad(s,gap-eps));continue}
    assert(clear(a,a.hole!,mm2mil(limits.innerPthToCopperMm)))
    if(a.shape==='OVAL'||a.shape==='ELLIPSE'&&s.w===s.h){
      const width=Math.min(s.w,s.h),dx=(s.w-width)/2,dy=(s.h-width)/2
      assert(p.clearLine({x1:s.x-dx,y1:s.y-dy,x2:s.x+dx,y2:s.y+dy,layerId:12,netName:'',width},gap-eps))
    }else assert(p.clearPad(s,gap-eps))
  }
}

// Require an unbroken component on each reference plane. All ground barrels
// (including existing PTHs) must overlap it at full neck width after drilling.
function connected(copper:Piece[],holes:Hole[],grounds:(Hole & {diameter:number,id:string})[],neck:number){
  const r=neck/2,undrilled=(p:Point)=>holes.every(q=>distance(p,q)>=r+q.hole/2-eps)
  const root=copper.find(p=>p.solid);assert(root)
  const reached=new Set([root]),rest=new Set(copper);rest.delete(root)
  for(const a of reached)for(const b of rest)if(copperContact(a,b,undrilled)){reached.add(b);rest.delete(b)}
  assert(!rest.size)
  return grounds.map(v=>{
    assert((v.diameter-v.hole)/2>=neck)
    const d=(v.diameter+v.hole)/4
    const points=Array.from({length:16},(_,i)=>({x:v.x+d*Math.cos(i*Math.PI/8),y:v.y+d*Math.sin(i*Math.PI/8)}))
    assert(points.some(p=>undrilled(p)&&copper.some(a=>a.covers(p,r))))
    return v.id
  })
}

/** The caller binds the reopened board, route and pour identities and normalizes
 * SDK fill units to mil. This gate independently checks actual reference copper. */
export function verifyStackReturn(plan:StackPlan,input:StackRouteInput & {maxDetourMil?:number},o:StackReturnObservation):Gate<StackReturnReport>{
  let path='/stack/return/input'
  try{
    const {board,placement,supplyNets,differentialPairs,minNeckMil:neck,maxReturnMil,maxDetourMil:budget=0}=input
    const {snapshot,capacitors}=placement,{rules}=plan,{lines,pours,poured}=o
    const vias=o.vias.map(v=>({...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)}))
    const stitches=o.stitches.map(v=>({...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)}))
    const pads=snapshot.parts.flatMap(p=>p.pads),all=[...vias,...stitches]
    const geometry=verifyStackRouting(plan,{lines,pads,vias:all,supplyNets,differentialPairs,maxReturnMil})
    if(!geometry.ok)return geometry
    const {copperOrder,signalLayers,ground:net,returns}=geometry.value
    assert(copperOrder.length===4&&signalLayers.length===2&&plan.copper.slice(1,-1).every(c=>c.role==='ground'))
    assert.deepEqual(snapshot.layers,{layerCount:4,copperOrder,activeCopper:[...copperOrder].sort((a,b)=>a-b),issue:null})
    assert(capacitors.length&&capacitors.every(c=>c.ground===net))
    assert.deepEqual(new Set(supplyNets),new Set(capacitors.map(c=>c.supply)))
    assert(Number.isFinite(neck)&&neck>eps&&neck<=rules.groundMil&&Number.isFinite(budget)&&budget>=0&&budget<=maxReturnMil)
    const faces=signalLayers.map(l=>l.layerId)
    const surface={board,rules,placement:{...placement,snapshot:{...snapshot,
      layers:{layerCount:2,activeCopper:faces,copperOrder:faces,issue:null}}}}
    const checked=verifyRoutes(surface,{lines,vias});if(!checked.ok)return checked
    const area=routeArea(surface),base={lines:checked.value.lines,vias:[...checked.value.vias]}
    for(const v of stitches){assert(v.net===net&&freeVia(area,base,{...v,net:''}));base.vias.push(v)}
    path='/stack/return/identity'
    assert(pours.length===2&&poured.length===2)
    const ids=[...snapshot.parts,...pads,...all,...lines,...pours,...poured.filter(p=>p.id!==p.parent),...poured.flatMap(p=>p.fills)].map(p=>p.id)
    assert(ids.every(id=>id.trim())&&new Set(ids).size===ids.length)
    const sdk=poured.some(p=>p.id===p.parent),gap=Math.max(rules.clearanceMil,sdk?pourClearanceMil:0)
    const through=snapshot.parts.flatMap(p=>p.pads.flatMap(q=>q.hole?[{...q,hole:q.hole,diameter:Math.min(q.w,q.h),key:p.ref+'.'+q.number}]:[]))
    const holes=[...through,...all],grounds=holes.filter(v=>v.net===net)
    assert([...through,...vias].some(v=>v.net===net))
    const inner={...area,pads:area.pads.filter(p=>p.all),through:new Map(through.map(p=>[p.key,p]))}
    const surfaces=new Map<number,Piece[]>(),planes:StackReturnReport['planes']=[]
    for(const {referenceId:layer} of signalLayers){
      path='/stack/return/plane/'+layer
      const {copper,solids}=readPlane(input,o,layer,net,rules.edgeMil,sdk)
      for(const p of copper)clearPlane(inner,plan,net,all,p,gap)
      path='/stack/return/connections/'+layer
      const groundIds=connected(copper,holes,grounds,neck)
      surfaces.set(layer,copper)
      planes.push({layer,solids:solids.length,strokes:copper.length-solids.length,signals:0,excluded:0,groundIds})
    }
    const detours:StackReturnReport['detours']=[],spent=new Map<string,number>()
    for(const {layerId,referenceId:layer} of signalLayers){
      const plane=planes.find(p=>p.layer===layer)!,face=surfaces.get(layer)!
      // signalProjections uses a two-face index. Bind that key only while
      // extracting endpoint cuts. Use the physical reference ID for all proof.
      const routed={lines:base.lines.filter(l=>l.layer===layerId),vias:base.vias,placed:{placement}}
      const segments=signalProjections(inner,routed,net,neck,sdk?new Map([[3-layerId,face]]):undefined)
      const missing=new Set(segments.map(s=>s.l.net))
      for(const {lines:run,projected} of projectionRuns(routed,segments)){
        const [l]=run,used=spent.get(l.net)??0
        path='/stack/return/projection/'+lines[checked.value.lines.indexOf(l)].id
        const w=witnessReturn({...projected,layerId:layer},surfaces,holes,budget-used,{board:routed,net})
        assert(w&&used+w.extraMil<=budget)
        if(w.extraMil){
          spent.set(l.net,used+w.extraMil)
          detours.push({layer,lines:run.map(t=>lines[checked.value.lines.indexOf(t)].id),width:projected.width,...w})
        }
        plane.signals+=run.length;missing.delete(l.net)
      }
      path='/stack/return/projection/plane/'+layer
      assert(!missing.size);plane.excluded=segments.length-plane.signals
    }
    const id=({source,index}:{source:'via'|'pad',index:number})=>(source==='via'?all:pads)[index].id
    return {ok:true,value:{net,minNeckMil:neck,planes,detours,returns:returns.map(q=>({via:id(q),ground:id(q.nearest),distanceMil:q.distanceMil}))},warnings:geometry.warnings}
  }catch{return reject('STACK_RETURN_UNVERIFIED',path,'proposal','核对两张参考地的实铜、禁铜区、反焊盘、最小铜颈和换层回流')}
}
