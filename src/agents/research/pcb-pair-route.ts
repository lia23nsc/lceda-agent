import assert from 'node:assert/strict'
import {lineLineDistance,mm2mil,padDistance,padLineDistance,pointSegmentDistance} from '../../kernel/checker/geometry.ts'
import {exact,parseDatum,reject,type Datum,type EvidenceIndex,type Gate} from './fact.ts'
import {pieces,type PourFill} from './pcb-pour-geometry.ts'
import {routeCoordinate,type Copper,type Trace} from './pcb-route-check.ts'
import {checkPairContext,type PairContext,type PairReview,type StackPairInput} from './pcb-stack-pair.ts'
import {auditPcbPart,type PcbPad,type PcbSnapshot} from './pcb-transfer.ts'

type Lane={net:string,from:string,to:string}
export type PairRule={pcbUuid:string,positive:Lane,negative:Lane,widthMil:number,gapMil:number,gapToleranceMil:number,
  maxSkewMil:number,maxUncoupledMil:number,layer:1|2,referenceNet:string,anchor:string}
export type PairInput={snapshot:PcbSnapshot,rule:Datum<PairRule>,index:EvidenceIndex,gridMil?:number,
  plane:{pcbUuid:string,layer:1|2,net:string,fill:PourFill}}
type Metrics={lengthMil:number[],coupledMil:number,uncoupledMil:number[],skewMil:number,gapMil:number[]}
type Point={x:number,y:number}
const eps=1e-7
const fail=(stage:string)=>reject('DIFFERENTIAL_UNVERIFIED','/pcb/pairs/'+stage,'proposal',
  '请核对差分端点、层别、线宽、铜边距、长度预算和连续参考地')
const text=(s:unknown)=>typeof s==='string'&&s.trim().length>0
const geom=(l:Trace)=>({...l,netName:l.net,layerId:l.layer})
const snap=(n:number,grid?:number)=>grid===undefined?n:routeCoordinate(Math.round(n/grid)*grid)

// Preserve the SDK receipt. Remove only floating-point noise when comparing measured line endpoints.
export const pairTrace=<T extends Trace>(l:T)=>({...l,x1:routeCoordinate(l.x1),y1:routeCoordinate(l.y1),
  x2:routeCoordinate(l.x2),y2:routeCoordinate(l.y2)})

function constraints({snapshot:s,rule,index,plane,gridMil}:PairInput|StackPairInput,ctx?:PairContext){
  assert(gridMil===undefined||Number.isFinite(gridMil)&&gridMil>eps)
  const fields='pcbUuid,positive,negative,widthMil,gapMil,gapToleranceMil,maxSkewMil,maxUncoupledMil,layer,referenceNet,anchor'
  const parsed=parseDatum(rule,(r):r is PairRule=>exact(r,fields+(ctx?',name,maxLengthMil,impedance':'')),index,'/pcb/pairs')
  assert(parsed.ok&&parsed.value.fact.source==='rule'&&parsed.value.evidenceIds.every(id=>index.get(id)!=='library'))
  const r=parsed.value.fact.value,{positive:p,negative:n,layer,widthMil:w,gapMil:g,gapToleranceMil:t}=r
  assert([p,n].every(l=>exact(l,'net,from,to')&&Object.values(l).every(text)))
  assert([w,g,t,r.maxSkewMil,r.maxUncoupledMil].every(v=>Number.isFinite(v)&&v>=0)&&w>eps&&g>t+eps)
  assert(new Set([p.net,n.net,r.referenceNet]).size===3&&new Set([p.from,p.to,n.from,n.to,r.anchor]).size===5)
  assert(s.unit==='mil'&&[s.projectId,s.schematicUuid,s.pcbUuid].every(text)&&s.pcbUuid===r.pcbUuid&&s.pcbUuid===plane.pcbUuid&&[1,2].includes(layer))
  if(!ctx)assert.deepEqual(s.layers,{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null})
  assert(text(r.referenceNet)&&plane.net===r.referenceNet&&plane.layer===(ctx?.referenceId??3-layer)&&plane.fill.fill&&text(plane.fill.id))
  const pads=new Map<string,PcbPad>(),ids=new Set([plane.fill.id]),refs=new Set<string>()
  for(const part of s.parts){
    auditPcbPart(part)
    assert(!refs.has(part.ref));refs.add(part.ref)
    for(const {id} of [part,...part.pads]){assert(!ids.has(id));ids.add(id)}
    for(const pad of part.pads){
      const pin=part.ref+'.'+pad.number
      assert(!pads.has(pin));pads.set(pin,pad)
    }
  }
  // This coupon has no independent outline calibration. Count a possible stroke
  // toward shorts, but require the undilated fill itself to carry the return.
  const outline=plane.fill.lineWidth
  assert(Number.isFinite(outline)&&outline>=0)
  const anchor=pads.get(r.anchor),[ground]=pieces({...plane.fill,lineWidth:0},w)
  assert(anchor?.net===plane.net&&ground.covers(anchor))
  if(ctx){
    assert(pads.size===5&&anchor.layer===12&&anchor.plated&&anchor.hole)
    assert((Math.min(anchor.w,anchor.h)-anchor.hole)/2+eps>=mm2mil(ctx.plan.limits.pthRingMm))
  }else assert(anchor.layer===plane.layer)
  const lanes=[p,n].map(({net,from,to})=>{
    const a=pads.get(from),b=pads.get(to)
    assert(a?.net===net&&b?.net===net&&a.layer===layer&&b.layer===layer)
    assert(Math.min(a.w,a.h,b.w,b.h)>=w&&[...pads.values()].filter(v=>v.net===net).length===2)
    return {a,b,net,layer,width:w}
  })
  const lands=[...pads].map(([num,pad])=>{
    const [w,h]=pad.rotation%180?[pad.h,pad.w]:[pad.w,pad.h]
    return {num,pad,w,h,x:pad.x,y:pad.y,shape:'RECT' as const,layerId:pad.layer,netName:pad.net}
  })
  const obstacles=lands.filter(a=>a.layerId!==plane.layer),drills:PcbPad[]=[]
  for(const land of lands){
    const {pad}=land
    if(pad.layer!==layer&&pad.net!==plane.net)assert(ground.clearPad(land,outline/2+eps))
    if(pad.hole&&pad.net===plane.net){
      // A plated pad still removes the bore. Preserve a neck to every adjacent void.
      assert(ground.covers(pad,w+pad.hole/2))
      assert(drills.every(d=>Math.hypot(pad.x-d.x,pad.y-d.y)>=w+(pad.hole!+d.hole!)/2))
      drills.push(pad)
    }
    if(lanes.some(l=>pad===l.a||pad===l.b))assert(obstacles.every(z=>z===land||
      (ctx?padDistance(land,z)+eps>=ctx.plan.rules.clearanceMil:padDistance(land,z)>eps)))
  }
  return {r,lanes,ground,obstacles,drills}
}

// Orient editor fragments by endpoint, consuming every edge once. Only merge forward collinear pieces.
function ordered(input:Trace[],a:PcbPad,b:PcbPad){
  const rest=new Set(input),out:Trace[]=[]
  assert(rest.size===input.length&&rest.size>0&&rest.size<=512)
  let {x,y}=a
  while(rest.size){
    const next=[...rest].filter(l=>l.x1===x&&l.y1===y||l.x2===x&&l.y2===y)
    assert(next.length===1)
    const [l]=next;rest.delete(l)
    const q=l.x1===x&&l.y1===y?l:{...l,x1:x,y1:y,x2:l.x1,y2:l.y1}
    const dx=q.x2-x,dy=q.y2-y,d=Math.hypot(dx,dy),last=out.at(-1)
    assert(Number.isFinite(d)&&d>eps&&(!dx||!dy||Math.abs(Math.abs(dx)-Math.abs(dy))<eps))
    if(last){
      const u=x-last.x1,v=y-last.y1
      assert(u*dx+v*dy>0)
      if(Math.abs(u*dy-v*dx)<eps*d){last.x2=q.x2;last.y2=q.y2}
      else out.push({...q})
    }else out.push({...q})
    x=q.x2;y=q.y2
  }
  assert(x===b.x&&y===b.y)
  for(const [i,t] of out.entries()){
    if(!i||i===out.length-1)assert(t.x1===t.x2||t.y1===t.y2)
    for(const z of out.slice(i+2))assert(lineLineDistance(geom(t),geom(z))>eps)
  }
  return out
}

/** Pair-only coupon check. Checks the entire projected corridor, including the space between tracks.
 * It does not qualify impedance, board-wide clearance, or a via transition. */
export function verifyPair(input:PairInput,copper:Copper):Gate<Metrics>{
  return measure(input,copper)
}

function measure(input:PairInput|StackPairInput,copper:Copper,ctx?:PairContext):Gate<Metrics>{
  let stage='source'
  try{
    const {r,lanes,ground,obstacles,drills}=constraints(input,ctx),{lines,vias}=copper
    stage='path'
    assert(Array.isArray(vias)&&!vias.length&&Array.isArray(lines)&&lines.every(t=>lanes.some(l=>l.net===t.net)&&
      t.layer===r.layer&&t.width===r.widthMil&&[t.x1,t.y1,t.x2,t.y2].every(Number.isFinite)))
    const measured=input.gridMil===undefined?lines:lines.map(pairTrace)
    if(input.gridMil!==undefined)assert(measured.every(t=>[t.x1,t.y1,t.x2,t.y2].every(n=>n===snap(n,input.gridMil))))
    const [p,n]=lanes.map(l=>ordered(measured.filter(t=>t.net===l.net),l.a,l.b))
    assert(p.length===n.length)
    for(const track of [p,n])for(const [i,t] of track.entries()){
      for(const land of obstacles){
        const gap=padLineDistance(land,geom(t))
        if(gap<=eps)assert(lanes.some(l=>l.net===t.net&&(!i&&land.pad===l.a||i===track.length-1&&land.pad===l.b)))
        if(ctx&&land.netName!==t.net)assert(gap+eps>=ctx.plan.rules.clearanceMil)
      }
    }
    stage='gap'
    const lengthMil=[0,0],gapMil:number[]=[],{widthMil:w,gapMil:g,gapToleranceMil:t}=r
    let common=0,side=0
    for(const [i,a] of p.entries()){
      assert(n.every(b=>lineLineDistance(geom(a),geom(b))>=g-t-eps))
      const b=n[i],dx=a.x2-a.x1,dy=a.y2-a.y1,len=Math.hypot(dx,dy),u=dx/len,v=dy/len
      const normal=(x:number,y:number)=>(y-a.y1)*u-(x-a.x1)*v
      const dist=normal(b.x1,b.y1),sep=Math.abs(dist)
      side||=Math.sign(dist)
      assert(side===Math.sign(dist)&&Math.abs(dist-normal(b.x2,b.y2))<eps&&Math.abs(sep-w-g)<=t+eps)
      // Intersect longitudinal intervals in the local tangent frame. Corners contribute unmatched tails.
      const start=(b.x1-a.x1)*u+(b.y1-a.y1)*v,end=(b.x2-a.x1)*u+(b.y2-a.y1)*v
      const overlap=Math.min(len,end)-Math.max(0,start)
      assert(overlap>eps)
      gapMil.push(sep-w);common+=overlap;lengthMil[0]+=len;lengthMil[1]+=Math.hypot(b.x2-b.x1,b.y2-b.y1)
      // The midpoint segment spans the common longitudinal interval, including bends.
      const gap={...geom(a),width:sep-w,x1:(a.x1+b.x1)/2,y1:(a.y1+b.y1)/2,x2:(a.x2+b.x2)/2,y2:(a.y2+b.y2)/2}
      assert(obstacles.every(z=>z.netName===a.net||z.netName===b.net||padLineDistance(z,gap)>eps))
      for(const l of [a,b])if(!ground.projects({...geom(l),width:w+sep})||drills.some(d=>
        pointSegmentDistance(d.x,d.y,l.x1,l.y1,l.x2,l.y2)<=(w+sep+d.hole!)/2+eps))return fail('plane')
    }
    const skewMil=Math.abs(lengthMil[0]-lengthMil[1]),uncoupledMil=lengthMil.map(l=>Math.max(0,l-common))
    if(ctx&&lengthMil.some(l=>l>ctx.maxLengthMil+eps))return fail('length')
    if(skewMil>r.maxSkewMil+eps)return fail('skew')
    if(uncoupledMil.some(l=>l>r.maxUncoupledMil+eps))return fail('uncoupled')
    return {ok:true,value:{lengthMil,coupledMil:common,uncoupledMil,skewMil,gapMil},warnings:[]}
  }catch{return fail(stage)}
}

/** Single-layer pair between aligned rows. A shared 45° section offsets the two bends by tan(22.5°). */
export function planPair(input:PairInput):Gate<Copper>{
  return generate(input)
}

function generate(input:PairInput|StackPairInput,ctx?:PairContext):Gate<Copper>{
  try{
    const {lanes}=constraints(input,ctx),[p,n]=lanes
    const vertical=p.a.x!==n.a.x,along=(a:Point)=>vertical?a.y:a.x,normal=(a:Point)=>vertical?a.x:a.y
    const point=(x:number,y:number)=>vertical?{x:y,y:x}:{x,y}
    const pitch=normal(n.a)-normal(p.a),rise=normal(p.b)-normal(p.a),run=along(p.b)-along(p.a)
    assert(along(p.a)===along(n.a)&&along(p.b)===along(n.b)&&normal(n.b)-normal(p.b)===pitch&&pitch)
    // Quantize the relative stagger once. Rounding each lane independently can lose a grid step of gap.
    const round=(v:number)=>snap(v,input.gridMil),stagger=round(Math.sign(rise)*pitch*(Math.SQRT2-1))
    const first=round((Math.abs(run)-Math.abs(rise)+stagger)/2)
    const lines=lanes.flatMap(({a,b,net,layer,width},i)=>{
      const points:Point[]=[a]
      if(rise){
        const lead=first-i*stagger
        assert(lead>0&&lead+Math.abs(rise)<Math.abs(run))
        const x=round(along(a)+Math.sign(run)*lead)
        points.push(point(x,normal(a)),point(round(x+Math.sign(run)*Math.abs(rise)),normal(b)))
      }
      points.push(b)
      return points.slice(1).map(({x:x2,y:y2},j)=>({net,layer,width,x1:points[j].x,y1:points[j].y,x2,y2}))
    })
    const value={lines,vias:[]},checked=measure(input,value,ctx)
    return checked.ok?{ok:true,value,warnings:[]}:checked
  }catch{return fail('plan')}
}

/** One surface pair over a single contiguous, grounded inner fill. No layer transitions. */
export function planStackPair(input:StackPairInput,review?:PairReview):Gate<Copper>{
  const ctx=checkPairContext(input,review);if(!ctx.ok)return ctx
  const result=generate(input,ctx.value)
  return result.ok?{...result,warnings:ctx.warnings}:result
}

export function verifyStackPair(input:StackPairInput,copper:Copper,review?:PairReview):Gate<Metrics &
  Pick<PairContext,'referenceId'|'designEvidence'> & {impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'}>{
  const ctx=checkPairContext(input,review);if(!ctx.ok)return ctx
  const result=measure(input,copper,ctx.value);if(!result.ok)return result
  const {referenceId,designEvidence}=ctx.value
  return {ok:true,value:{...result.value,referenceId,designEvidence,impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'},warnings:ctx.warnings}
}
