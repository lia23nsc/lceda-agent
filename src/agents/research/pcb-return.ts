import {lineLineDistance,padLineDistance,pointSegmentDistance,type GeomLine} from '../../kernel/checker/geometry.ts'
import type {Piece} from './pcb-pour-geometry.ts'
import type {Area,Site,Trace,Via} from './pcb-route-check.ts'
import type {Placement} from './pcb-placement.ts'

const faces=[1,2] as const
export const pourClearanceMil=10
type SignalBoard<T extends Trace>={lines:T[],vias:Via[],placed:{placement:Placement}}
type Terminal={pin:Site|Via,shape:'rect'|'circle'|null}
const eps=1e-7

// Intersect the signal axis with a measured antipad edge offset by the required return
// radius. Bound the SDK's observed arc fit and the 0.1 mil pad size quantization separately.
function exitAt(p:Piece,{pin,shape}:Terminal,l:Trace,t:number,forward:boolean,width:number){
  const {x1,y1}=l,dx=l.x2-x1,dy=l.y2-y1,dir=forward?1:-1,length=Math.hypot(dx,dy)
  const along=(v:number)=>dir*(v-t)>0&&v>0&&v<1
  const pad='diameter' in pin?undefined:pin
  const radius='diameter' in pin?pin.diameter/2:pin.w/2,offset=p.offset-width/2
  const bound=radius+pourClearanceMil+width/2+0.15+eps
  let cap:number|undefined
  for(const [i,e] of p.edges.entries()){
    let v:number
    if(e.arc){
      if(shape!=='circle')continue
      const a=e.arc,h=dir*(dx*(a.x-x1)+dy*(a.y-y1))/length
      if(Math.hypot(a.x-pin.x,a.y-pin.y)>0.065||Math.abs(a.radius-radius-p.offset-pourClearanceMil-0.1)>0.05+eps)continue
      // A neighbouring clearance may truncate the arc. Intersect the near side of the
      // circular stroke cap at a real end only, never an intermediate subdivision.
      if(offset>0)for(const [x,y,j] of [[e.x1,e.y1,i-1],[e.x2,e.y2,i+1]]){
        if(p.edges[j]?.arc===a)continue
        const cross=(dx*(y-y1)-dy*(x-x1))/length
        const at=((x-x1)*dx+(y-y1)*dy)/length**2-dir*Math.sqrt(offset**2-cross**2)/length
        if(!along(at)||cap!==undefined&&dir*(at-cap)>=0)continue
        const q={x:x1+dx*at,y:y1+dy*at}
        if(Math.hypot(q.x-pin.x,q.y-pin.y)<=bound&&p.covers(q,width/2))cap=at
      }
      // When the return is wider than the outline, a rounded intersection can
      // fall just inside the void. Round toward copper, then recheck full coverage.
      const rounding=offset<0?Math.min(eps/10,8*Number.EPSILON*Math.max(Math.abs(a.x),Math.abs(a.y),length)):0
      const r=a.radius-offset+rounding,d=(dx*(a.y-y1)-dy*(a.x-x1))/length
      v=dir*(h+Math.sqrt(r*r-d*d))/length
      if(!along(v))continue
      const x=x1+dx*v,y=y1+dy*v
      if(Math.hypot(x-pin.x,y-pin.y)>bound)continue
      const u=a.x+(x-a.x)*a.radius/r,w=a.y+(y-a.y)*a.radius/r
      if(u<e.left-eps||u>e.right+eps||w<e.bottom-eps||w>e.top+eps)continue
    }else{
      if(!pad||shape!=='rect')continue
      const vertical=e.x1===e.x2
      if(!vertical&&e.y1!==e.y2)continue
      const [axis,start,delta,centre,size]=vertical?[e.x1,x1,dx,pad.x,pad.w]:[e.y1,y1,dy,pad.y,pad.h]
      const extra=Math.abs(axis-centre)-size/2-p.offset-pourClearanceMil
      if(extra<0||extra>0.1+(Number.isInteger(size*10)?0.025:0)+eps||(axis-centre)*delta*dir<=0)continue
      v=(axis-start-Math.sign(axis-centre)*offset)/delta
      if(!along(v))continue
      const side=vertical?y1+v*dy:x1+v*dx
      if(vertical?side<e.bottom||side>e.top||Math.abs(side-pad.y)>pad.h/2:
        side<e.left||side>e.right||Math.abs(side-pad.x)>pad.w/2)continue
    }
    if(p.covers({x:x1+dx*v,y:y1+dy*v},width/2))return v
  }
  return cap
}

// Walk only same-face copper incident to a real termination, stopping on first exit from its
// convex antipad. A bend or SDK split inside it must never restart the exclusion distance.
export function signalProjections<T extends Trace>(area:Area,board:SignalBoard<T>,net:string,neck:number,measured?:ReadonlyMap<number,Piece[]>){
  const supply=new Set(board.placed.placement.capacitors.map(c=>c.supply))
  const segments=board.lines.filter(l=>l.net!==net&&!supply.has(l.net)).map(l=>({l,a:0,z:1}))
  const width=Math.max(neck,area.r.signalMil),gap=Math.max(area.r.clearanceMil,measured?pourClearanceMil:0),margin=width/2+gap
  function contact(l:T,t:number,forward:boolean,terminal:Terminal){
    const {pin}=terminal
    const {x1,y1,x2,y2}=l,dx=x2-x1,dy=y2-y1,layerId=3-l.layer
    const surface=measured?.get(layerId)?.filter(p=>p.solid)
    if(!surface||gap!==pourClearanceMil||surface.some(p=>p.covers({x:x1+dx*t,y:y1+dy*t},width/2)))return t
    const end=surface.map(p=>exitAt(p,terminal,l,t,forward,width)).find(v=>v!==undefined)
    if(end===undefined)return t
    const part={x1:x1+dx*t,y1:y1+dy*t,x2:x1+dx*end,y2:y1+dy*end,width,layerId,netName:l.net}
    if(board.lines.some(q=>q.layer===layerId&&q.net!==net&&lineLineDistance(part,{...q,layerId,netName:q.net})<gap)||
      board.vias.some(v=>v!==pin&&v.net!==net&&pointSegmentDistance(v.x,v.y,part.x1,part.y1,part.x2,part.y2)<margin+v.diameter/2)||
      area.pads.some(p=>p!==pin&&p.netName!==net&&(p.all||p.layerId===layerId)&&padLineDistance(p,part)<gap))return t
    return end
  }
  function trim(pin:{net:string,x:number,y:number},inside:(x:number,y:number)=>boolean,terminal?:Terminal){
    for(const layer of terminal?faces:[1]){
      const nodes=new Set([`${pin.x}/${pin.y}`])
      for(const node of nodes)for(const s of segments){
        const {net,layer:face,x1,y1,x2,y2}=s.l
        if(net!==pin.net||layer!==face)continue
        const start=`${x1}/${y1}`,end=`${x2}/${y2}`
        if(node!==start&&node!==end)continue
        const forward=node===start
        let a=forward?0:1,z=forward?1:0
        if(inside(forward?x2:x1,forward?y2:y1)){
          nodes.add(forward?end:start);a=z
        }else for(let i=0;i<52;i++){
          const t=(a+z)/2
          if(inside(x1+(x2-x1)*t,y1+(y2-y1)*t))a=t;else z=t
        }
        if(terminal?.shape&&measured&&a!==z)a=contact(s.l,a,forward,terminal)
        if(forward)s.a=Math.max(s.a,a);else s.z=Math.min(s.z,a)
      }
    }
  }
  const circle=(p:{x:number,y:number},r:number)=>(x:number,y:number)=>Math.hypot(x-p.x,y-p.y)<=r+margin
  const box=(p:{x:number,y:number,w:number,h:number},d=margin)=>(x:number,y:number)=>
    Math.hypot(Math.max(0,Math.abs(x-p.x)-p.w/2),Math.max(0,Math.abs(y-p.y)-p.h/2))<=d
  for(const v of board.vias)trim(v,circle(v,v.diameter/2),{pin:v,shape:'circle'})
  for(const part of board.placed.placement.snapshot.parts)for(const p of part.pads)if(p.layer===12&&p.plated&&p.hole){
    const land=area.sites.get(part.ref+'.'+p.number)!
    const shape=p.shape==='RECT'?p.round===0?'rect':null:p.w===p.h?'circle':null
    trim(p,shape==='rect'?box(land):circle(p,Math.min(p.w,p.h)/2),{pin:land,shape})
  }
  for(const b of area.bodies)for(const p of b.ports)trim(p,box(b,width/2+area.r.clearanceMil))
  return segments.map(({l,a,z})=>{
    const {x1,y1,x2,y2}=l
    const projected=a>=z?null:{x1:a===0?x1:x1+(x2-x1)*a,y1:a===0?y1:y1+(y2-y1)*a,x2:z===1?x2:x1+(x2-x1)*z,y2:z===1?y2:y1+(y2-y1)*z,
      width,layerId:3-l.layer,netName:l.net}
    return {l,projected}
  })
}

// Join only plain collinear SDK splits. Real terminals, corners and branches stay fixed.
export function* projectionRuns<T extends Trace>(board:SignalBoard<T>,segments:ReturnType<typeof signalProjections<T>>){
  const joints=new Map<string,typeof segments>(),pins=[...board.vias,...board.placed.placement.snapshot.parts.flatMap(p=>p.pads)]
  const key=(l:T,x:number,y:number)=>JSON.stringify([l.net,l.layer,x,y])
  for(const s of segments){
    const l=s.l
    for(const k of [key(l,l.x1,l.y1),key(l,l.x2,l.y2)])joints.set(k,[...joints.get(k)??[],s])
  }
  const unused=new Set(segments)
  for(const start of unused){
    unused.delete(start)
    if(!start.projected)continue
    const {l}=start,lines=[l],p={...start.projected}
    for(const left of [false,true])while(true){
      const [x,y]=left?[p.x1,p.y1]:[p.x2,p.y2],adjacent=joints.get(key(l,x,y))
      if(adjacent?.length!==2||pins.some(q=>q.net===l.net&&q.x===x&&q.y===y&&(!('layer' in q)||q.layer===12||q.layer===l.layer)))break
      const next=adjacent.find(s=>unused.has(s)),n=next?.projected
      if(!n||!next||next.l.width!==l.width)break
      const far=x===n.x1&&y===n.y1?[n.x2,n.y2]:x===n.x2&&y===n.y2?[n.x1,n.y1]:null
      if(!far)break
      const [u,v]=far,dx=p.x2-p.x1,dy=p.y2-p.y1
      if((u-x)*dy!==(v-y)*dx||((u-x)*dx+(v-y)*dy)*(left?-1:1)<=0)break
      unused.delete(next)
      if(left){p.x1=u;p.y1=v;lines.unshift(next.l)}else{p.x2=u;p.y2=v;lines.push(next.l)}
    }
    yield {lines,projected:p}
  }
}

type Point={x:number,y:number}
type Drill=Point & {hole:number}
type Surface=Pick<Piece,'solid'|'projects'> & Partial<Pick<Piece,'edges'|'covers'>>
type Reference={board:SignalBoard<Trace>,net:string}
export type ReturnWitness={path:Point[],offsetMil:number,extraMil:number}

const distance=(p:Point,q:Point)=>Math.hypot(p.x-q.x,p.y-q.y)

// Use only the measured face. An annulus may bridge spokes on that face, but
// can never justify a change of reference layer or a path across a drill.
function joinedReturn(span:GeomLine,face:readonly Surface[],holes:Drill[],limit:number,{board,net}:Reference):ReturnWitness|undefined{
  const {placement}=board.placed
  if(!net||!placement.capacitors.length||!placement.capacitors.every(c=>c.ground===net))return
  const {layerId,width,x1,y1,x2,y2}=span,r=width/2,a={x:x1,y:y1},b={x:x2,y:y2},length=distance(a,b)
  const offset=(p:Point)=>pointSegmentDistance(p.x,p.y,x1,y1,x2,y2)
  const points=[a,b],shapes:((p:Point,r:number)=>boolean)[]=[],solids=face.filter(p=>p.solid)
  function node(x:number,y:number){
    const p={x,y}
    if(offset(p)<=limit&&distance(a,p)+distance(p,b)<=length+limit&&!points.some(q=>distance(p,q)<eps))points.push(p)
  }
  function wire({x1,y1,x2,y2,width}:Pick<Trace,'x1'|'x2'|'y1'|'y2'|'width'>){
    if(width<span.width)return
    shapes.push((p,d)=>pointSegmentDistance(p.x,p.y,x1,y1,x2,y2)+d<=width/2)
    node(x1,y1);node(x2,y2);node((x1+x2)/2,(y1+y2)/2)
    const len=Math.hypot(x2-x1,y2-y1)
    if(len>2*width)for(const d of [Math.min(len/2,1.5*width),-width/2]){
      const x=(x2-x1)*d/len,y=(y2-y1)*d/len
      node(x1+x,y1+y);node(x2-x,y2-y)
    }
  }
  for(const p of face)if(!p.solid)p.edges?.forEach(wire)
  for(const l of board.lines)if(l.net===net&&l.layer===layerId)wire(l)
  function annulus({x,y,hole}:Drill,radius:number){
    if(!holes.some(v=>v.x===x&&v.y===y&&v.hole===hole))return false
    const ring=(radius+hole/2)/2
    for(let i=0;i<16;i++)node(x+ring*Math.cos(i*Math.PI/8),y+ring*Math.sin(i*Math.PI/8))
    return true
  }
  for(const v of board.vias)if(v.net===net){
    if(!annulus(v,v.diameter/2))return
    shapes.push((p,d)=>distance(p,v)+d<=v.diameter/2)
  }
  for(const part of placement.snapshot.parts)for(const p of part.pads){
    if(p.net!==net||p.layer!==layerId&&!(p.layer===12&&p.plated&&p.hole))continue
    const {x,y}=p,[w,h]=p.rotation%180?[p.h,p.w]:[p.w,p.h]
    // SDK pin centres and dimensions are quantized to 0.1 mil. Inscribe the
    // guaranteed part of the land even at the extremes of both rounding errors.
    const radius=Math.min(w,h)/2-0.1
    if(p.shape==='RECT'&&p.round===0)shapes.push((q,d)=>Math.abs(q.x-x)+d<=w/2-.075&&Math.abs(q.y-y)+d<=h/2-.075)
    else shapes.push((q,d)=>distance(p,q)+d<=radius)
    if(!p.hole)node(x,y)
    else if(!annulus({x,y,hole:p.hole},radius))return
  }
  const covered=(p:Point,d:number)=>shapes.some(f=>f(p,d))||solids.some(s=>s.covers?.(p,d))
  // A cell is accepted only when its entire circumscribed disk is copper, or
  // it lies wholly outside the swept return. Unresolved cells fail closed.
  function fits(u:Point,v:Point){
    if(holes.some(h=>pointSegmentDistance(h.x,h.y,u.x,u.y,v.x,v.y)<=r+h.hole/2))return false
    if(shapes.some(f=>f(u,r)&&f(v,r))||solids.some(s=>s.projects({...span,x1:u.x,y1:u.y,x2:v.x,y2:v.y})))return true
    function cell(x:number,y:number,w:number,h:number,depth:number):boolean{
      const d=Math.hypot(w,h),gap=pointSegmentDistance(x,y,u.x,u.y,v.x,v.y)-r
      if(gap>d||covered({x,y},d))return true
      if(!depth||gap<=0&&!covered({x,y},0))return false
      return w>=h?cell(x-w/2,y,w/2,h,depth-1)&&cell(x+w/2,y,w/2,h,depth-1):
        cell(x,y-h/2,w,h/2,depth-1)&&cell(x,y+h/2,w,h/2,depth-1)
    }
    return cell((u.x+v.x)/2,(u.y+v.y)/2,Math.abs(u.x-v.x)/2+r,Math.abs(u.y-v.y)/2+r,20)
  }
  if(!fits(a,a)||!fits(b,b))return
  if(fits(a,b))return {path:[a,b],extraMil:0,offsetMil:0}
  if(!limit||points.length>192)return
  const open=new Set(points),cost=new Map([[a,0]]),prev=new Map<Point,Point>()
  const estimate=(p:Point)=>(cost.get(p)??Infinity)+distance(p,b)
  while(open.size){
    const [u]=[...open].sort((p,q)=>estimate(p)-estimate(q))
    if(!cost.has(u))return
    if(u===b){
      const path=[b]
      while(path[0]!==a)path.unshift(prev.get(path[0])!)
      const extraMil=cost.get(b)!-length,offsetMil=Math.max(...path.map(offset))
      if(extraMil>0&&extraMil<=limit&&offsetMil<=limit)return {path,extraMil,offsetMil}
      return
    }
    open.delete(u)
    for(const v of open){
      const d=cost.get(u)!+distance(u,v)
      if(d>=(cost.get(v)??Infinity)||d+distance(v,b)>length+limit||!fits(u,v))continue
      cost.set(v,d);prev.set(v,u)
    }
  }
}

// Opposing antipads may require crossing the projection axis. At most 5 × 32 × 2 paths.
function* staggeredPaths(a:Point,b:Point,length:number,r:number,limit:number){
  const ux=(b.x-a.x)/length,uy=(b.y-a.y)/length,step=Math.min(1,r/2)
  const leads=new Set([1,2,2.5,3,4].map(k=>Math.min(length/4,k*r)))
  for(const t of leads)for(let i=1;i<=32&&i*step<=limit;i++)for(const sign of [-1,1]){
    const d=sign*i*step,x=t*ux-d*uy,y=t*uy+d*ux
    yield [a,{x:a.x+x,y:a.y+y},{x:b.x-x,y:b.y-y},b]
  }
}

/** Every leg, including both ends, must fit at full width on the specified reference face after drilling. */
export function witnessReturn(span:GeomLine,surfaces:ReadonlyMap<number,ReadonlyArray<Surface>>,holes:Drill[],limit=0,
  reference?:Reference):ReturnWitness|undefined{
  const {x1,y1,x2,y2,width,layerId}=span,dx=x2-x1,dy=y2-y1,length=Math.hypot(dx,dy)
  if(![length,width,limit].every(Number.isFinite)||length<=0||width<=0||limit<0)return
  const a={x:x1,y:y1},b={x:x2,y:y2},solids=surfaces.get(layerId)?.filter(p=>p.solid)
  const clear=(p:Point,q:Point)=>holes.every(h=>pointSegmentDistance(h.x,h.y,p.x,p.y,q.x,q.y)>(width+h.hole)/2)
  if(!solids?.length||!clear(a,a)||!clear(b,b))return
  if(clear(a,b)&&solids.some(p=>p.projects(span)))return {path:[a,b],offsetMil:0,extraMil:0}
  const joined=()=>reference&&joinedReturn(span,surfaces.get(layerId)!,holes,limit,reference)
  if(!limit)return joined()
  const leg=(p:Point,q:Point)=>({...span,x1:p.x,y1:p.y,x2:q.x,y2:q.y})
  const candidates=solids.filter(p=>p.projects(leg(a,a))&&p.projects(leg(b,b)))
  if(!candidates.length)return joined()
  // Only the search is discrete. Each proposed path is checked continuously. Its
  // maximum deviation from the original segment occurs at a vertex by convexity.
  const steps=Math.min(64,Math.ceil(limit/(width/2)))
  let best:ReturnWitness|undefined
  const consider=(path:Point[],offsetMil:number)=>{
    const legs=path.slice(1).map((q,j)=>leg(path[j],q))
    const extraMil=legs.reduce((sum,l)=>sum+Math.hypot(l.x2-l.x1,l.y2-l.y1),0)-length
    if(!(extraMil>0&&extraMil<=limit&&offsetMil<=limit))return
    if(best&&(extraMil>best.extraMil||extraMil===best.extraMil&&offsetMil>=best.offsetMil))return
    if(!path.slice(1).every((q,j)=>clear(path[j],q))||!candidates.some(p=>legs.every(l=>p.projects(l))))return
    best={path,extraMil,offsetMil}
  }
  for(let i=1;i<=steps;i++)for(const sign of [-1,1]){
    const d=sign*limit*i/steps
    const at=(t:number)=>({x:x1+dx*t-dy*d/length,y:y1+dy*t+dx*d/length})
    for(const path of [[a,at(0.5),b],[a,at(0.25),at(0.75),b],[a,at(0),at(1),b]]){
      consider(path,Math.abs(d))
    }
  }
  const prior=best??joined()
  if(prior)return prior
  for(const path of staggeredPaths(a,b,length,width/2,limit)){
    const offset=Math.max(...path.slice(1,-1).map(p=>pointSegmentDistance(p.x,p.y,x1,y1,x2,y2)))
    consider(path,offset)
  }
  return best
}
