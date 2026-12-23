import assert from 'node:assert/strict'
import {lineLineDistance,padLineDistance,pointSegmentDistance,type GeomLine,type GeomPad} from '../../kernel/checker/geometry.ts'

type Point={x:number,y:number}
export type Path=(string|number)[]
export type PourFill={id:string,fill:boolean,lineWidth:number,path:Path[]}
export type Piece=ReturnType<typeof piece>
const eps=1e-7
type Arc=Point & {radius:number}
type Edge=GeomLine & {arc?:Arc,loss:number,left:number,right:number,top:number,bottom:number}
const distance=(p:Point,e:GeomLine)=>pointSegmentDistance(p.x,p.y,e.x1,e.y1,e.x2,e.y2)
const line=(x1:number,y1:number,x2:number,y2:number):GeomLine=>({x1,y1,x2,y2,width:0,layerId:0,netName:''})
const separated=(a:Edge,b:GeomLine,d:number)=>a.left>Math.max(b.x1,b.x2)+d||a.right<Math.min(b.x1,b.x2)-d||
  a.bottom>Math.max(b.y1,b.y2)+d||a.top<Math.min(b.y1,b.y2)-d

// Subdivide at every cardinal extremum. A chord's AABB then bounds its entire arc.
// Chords are only a broad phase. Use the circle at a limiting clearance or projection.
function contour(path:Path,width:number){
  assert(Array.isArray(path)&&path.length>=5&&path.length<=32768&&(path[2]==='L'||path[2]==='ARC'))
  const edges:Edge[]=[],points:Point[]=[]
  const append=(x:number,y:number,arc?:Arc,loss=0)=>{
    assert(points.length<32768&&Number.isFinite(x)&&Number.isFinite(y))
    const p=points.at(-1)
    if(p){
      assert(Math.hypot(x-p.x,y-p.y)>eps)
      edges.push({...line(p.x,p.y,x,y),width,arc,loss,left:Math.min(p.x,x),right:Math.max(p.x,x),
        bottom:Math.min(p.y,y),top:Math.max(p.y,y)})
    }
    points.push({x,y})
  }
  for(let i=0;i<path.length;){
    const command=path[i],a=points.at(-1)
    if(command==='L'||command==='ARC')i++
    const angle=command==='ARC'?path[i++]:undefined,x=path[i++],y=path[i++]
    assert(typeof x==='number'&&typeof y==='number'&&Number.isFinite(x)&&Number.isFinite(y))
    if(command!=='ARC'){append(x,y);continue}
    assert(!width&&a&&typeof angle==='number'&&Math.abs(angle)>eps&&Math.abs(angle)<360)
    assert(i===path.length||path[i]==='L'||path[i]==='ARC')
    const theta=angle*Math.PI/180,t=.5/Math.tan(theta/2),dx=x-a.x,dy=y-a.y
    const cx=a.x+dx/2-t*dy,cy=a.y+dy/2+t*dx,radius=Math.hypot(a.x-cx,a.y-cy)
    const arc={x:cx,y:cy,radius},start=Math.atan2(a.y-cy,a.x-cx),dir=Math.sign(theta)
    const cuts=[Math.abs(theta)]
    for(let k=-6;k<=6;k++){
      const at=(k*Math.PI/2-start)*dir
      if(at*radius>eps&&(Math.abs(theta)-at)*radius>eps)cuts.push(at)
    }
    let from=0
    for(const end of cuts.sort((a,b)=>a-b)){
      const count=Math.ceil((end-from)/Math.min(Math.PI/8,Math.sqrt(8*.025/radius)))
      assert(count>0&&count+points.length<=32768)
      const step=(end-from)/count,loss=2*radius*Math.sin(step/4)**2
      for(let j=1;j<=count;j++){
        const phi=start+dir*(from+j*step)
        if(j===count&&end===Math.abs(theta))append(x,y,arc,loss)
        else append(cx+radius*Math.cos(phi),cy+radius*Math.sin(phi),arc,loss)
      }
      from=end
    }
  }
  return {points,edges}
}

export function readContour(path:Path){
  return contour(path,0).points
}

function onArc(e:Edge,x:number,y:number){
  return x>=e.left-eps&&x<=e.right+eps&&y>=e.bottom-eps&&y<=e.top+eps
}

function radial(e:Edge,x:number,y:number){
  const c=e.arc!,dx=x-c.x,dy=y-c.y,d=Math.hypot(dx,dy)
  if(!d)return c.radius
  return onArc(e,c.x+c.radius*dx/d,c.y+c.radius*dy/d)?Math.abs(d-c.radius):Infinity
}

// Exact bounded arc/segment minimum. Check endpoints, the perpendicular, and both intersections.
function clear(e:Edge,l:GeomLine,d:number){
  if(separated(e,l,d+e.width/2))return true
  d*=1-32*Number.EPSILON
  if(!e.arc)return lineLineDistance(e,l)>=d
  const {x1,y1,x2,y2}=l,c=e.arc
  if(Math.min(radial(e,x1,y1),radial(e,x2,y2),distance({x:e.x1,y:e.y1},l),distance({x:e.x2,y:e.y2},l))<d)return false
  const dx=x2-x1,dy=y2-y1,length=Math.hypot(dx,dy)
  if(!length)return true
  const u=dx/length,v=dy/length,t=(c.x-x1)*u+(c.y-y1)*v,h=Math.abs((c.x-x1)*v-(c.y-y1)*u)
  if(h>c.radius)return t<0||t>length||radial(e,x1+t*u,y1+t*v)>=d
  const offset=Math.sqrt(c.radius**2-h**2)
  for(const s of [t-offset,t+offset])if(s>=0&&s<=length&&onArc(e,x1+s*u,y1+s*v))return false
  return true
}

// The centre of a disk smaller than the outline may travel just outside the original
// polygon. Its coverage can only change at parallel lines, concentric arcs or end caps.
function coveredSpan(edges:Edge[],l:GeomLine,d:number,covered:(p:Point)=>boolean){
  const {x1,y1,x2,y2}=l,dx=x2-x1,dy=y2-y1,len=Math.hypot(dx,dy)
  if(!len)return true // Both endpoint disks were checked by the caller.
  const u=dx/len,v=dy/len,cuts=[0,len]
  const cut=(at:number)=>{if(at>0&&at<len)cuts.push(at)}
  const circle=(x:number,y:number,r:number)=>{
    const t=(x-x1)*u+(y-y1)*v,h=(x-x1)*v-(y-y1)*u
    if(Math.abs(h)>r+eps)return
    const s=Math.sqrt(Math.max(0,r*r-h*h));cut(t-s);cut(t+s)
  }
  for(const e of edges){
    if(separated(e,l,d+eps))continue
    circle(e.x1,e.y1,d);circle(e.x2,e.y2,d)
    if(e.arc){
      const {x,y,radius}=e.arc
      circle(x,y,radius+d);if(radius>=d)circle(x,y,radius-d)
    }else{
      const a=e.x2-e.x1,b=e.y2-e.y1,cross=a*v-b*u
      if(!cross)continue
      const t=(a*(e.y1-y1)-b*(e.x1-x1))/cross,s=d*Math.hypot(a,b)/cross
      cut(t-s);cut(t+s)
    }
  }
  cuts.sort((a,b)=>a-b)
  for(let i=1;i<cuts.length;i++)if(cuts[i]>cuts[i-1]){
    const t=(cuts[i]+cuts[i-1])/2
    if(!covered({x:x1+t*u,y:y1+t*v}))return false
  }
  return true
}

// A short subdivision on a smooth boundary is not a throat. At a local minimum the
// next step in either direction on either boundary cannot shorten the gap.
function auditRing(edges:Edge[],neck:number){
  const n=edges.length,c=edges[0].arc
  // A circular contour's diameter is exact. Opposing subdivision chords would
  // understate it by twice their sagitta. Keep the same self-intersection checks.
  if(c&&edges.every(e=>e.arc&&Math.hypot(e.arc.x-c.x,e.arc.y-c.y)+Math.abs(e.arc.radius-c.radius)<eps)){
    assert(2*c.radius>=neck);neck=eps
  }
  const vertex=(i:number,j:number)=>{
    const a=edges[i],b=edges[j],prev=edges[(i+n-1)%n],before=edges[(j+n-1)%n]
    const dx=b.x2-b.x1,dy=b.y2-b.y1
    const t=((a.x1-b.x1)*dx+(a.y1-b.y1)*dy)/(dx*dx+dy*dy)
    if(t>1+eps)return
    const x=b.x1+dx*Math.max(0,t)-a.x1,y=b.y1+dy*Math.max(0,t)-a.y1
    if(Math.hypot(x,y)>=neck+a.loss+b.loss-eps)return
    if(t<0&&(before.x1-b.x1)*x+(before.y1-b.y1)*y< -eps)return
    const along=(a.x2-a.x1)*x+(a.y2-a.y1)*y
    if(along<=eps&&((prev.x1-a.x1)*x+(prev.y1-a.y1)*y<=eps||t>=0&&Math.abs(along)<eps&&
      (a.x2-a.x1)*dx+(a.y2-a.y1)*dy<0))throw Error('copper neck')
  }
  const order=[...edges.keys()].sort((i,j)=>edges[i].left-edges[j].left)
  for(const [k,i] of order.entries()){
    const a=edges[i],next=edges[(i+1)%n],prev=edges[(i+n-1)%n]
    assert(distance({x:a.x1,y:a.y1},next)>eps&&distance({x:next.x2,y:next.y2},a)>eps)
    for(let m=k+1;m<n;m++){
      const j=order[m],b=edges[j]
      if(b.left>a.right+neck)break
      if(b===prev||b===next||separated(a,b,neck))continue
      if(!separated(a,b,eps))assert(lineLineDistance(a,b)>a.loss+b.loss+eps)
      if(neck>eps){vertex(i,j);vertex(j,i)}
    }
  }
}

function ring(path:Path,width:number,neck:number){
  // The SDK can serialize a solid's closing vertex one floating-point step away.
  // Rebuild the last line/arc with the shared endpoint, leaving raw measurements and strokes intact.
  if(!width&&Array.isArray(path)&&path.length>=5){
    const end=path.length-2
    for(const i of [0,1]){
      const first=path[i],last=path[end+i]
      assert(typeof first==='number'&&typeof last==='number'&&
        Math.abs(first-last)<=Math.min(1e-12,Number.EPSILON*Math.max(Math.abs(first),Math.abs(last))))
    }
    path=[...path.slice(0,end),path[0],path[1]]
  }
  const {points,edges}=contour(path,width),start=points[0]
  const area=edges.reduce((s,e)=>s+e.x1*e.y2-e.x2*e.y1,0)
  if(!width){
    assert(Math.abs(area)>eps&&edges.length>=3);assert.deepEqual(points.at(-1),start)
    auditRing(edges,neck)
  }
  const inside=({x,y}:Point)=>{
    let hit=false
    for(const {x1,y1,x2,y2,arc} of edges)if((y1>y)!==(y2>y)){
      const at=arc?arc.x+Math.sign(x1+x2-2*arc.x)*Math.sqrt(Math.max(0,arc.radius**2-(y-arc.y)**2)):
        x1+(x2-x1)*(y-y1)/(y2-y1)
      if(x<at)hit=!hit
    }
    return hit
  }
  return {edges,inside,area,start}
}

// An SDK solid has one exterior and oppositely wound, disjoint holes (nonzero rule).
// A stroke can contain multiple independent paths. Treat each as a separate piece of copper.
export function pieces(fill:PourFill,neck:number){
  const {path,lineWidth:w}=fill
  assert(Array.isArray(path)&&path.length&&Number.isFinite(w)&&Number.isFinite(neck)&&neck>eps&&typeof fill.fill==='boolean')
  assert(fill.fill?w>=0:w>=neck)
  // Only a separately verified circular perimeter stroke contributes to both sides of a neck.
  // The unexpanded contours must still be simple, disjoint and correctly nested.
  const core=Math.max(neck-w,eps),rings=path.map(p=>ring(p,fill.fill?0:w,core))
  if(!fill.fill)return rings.map(r=>piece([r],w,neck,false))
  const [outer,...holes]=rings.sort((a,b)=>Math.abs(b.area)-Math.abs(a.area))
  for(const h of holes){
    assert(h.area*outer.area<0&&outer.inside(h.start))
    for(const r of rings)if(h!==r){
      assert(!h.inside(r.start))
      assert(r.edges.every(a=>h.edges.every(b=>separated(a,b,core)||
        (b.arc?clear(b,a,core+a.loss):clear(a,b,core)))))
    }
  }
  return [piece(rings,w,neck,true)]
}

function piece(rings:ReturnType<typeof ring>[],width:number,neck:number,solid:boolean){
  const edges=rings.flatMap(r=>r.edges),r=neck/2,offset=solid?width/2:0
  const inside=(p:Point)=>solid&&rings[0].inside(p)&&!rings.slice(1).some(h=>h.inside(p))
  const covers=(p:Point,radius=r)=>{
    if(!solid)return edges.some(e=>distance(p,e)+radius<=width/2+eps)
    const d=radius-offset,axis=line(p.x,p.y,p.x,p.y)
    if(d>0)return inside(p)&&edges.every(e=>clear(e,axis,d))
    return inside(p)||edges.some(e=>!clear(e,axis,eps-d))
  }
  const projects=(l:GeomLine)=>{
    if(!solid||!(l.width>0))return false
    const a={x:l.x1,y:l.y1},b={x:l.x2,y:l.y2},axis={...l,width:0},radius=l.width/2
    if(inside(a)&&edges.every(e=>clear(e,axis,Math.max(eps,radius-offset))))return true
    if(radius>offset||!covers(a,radius)||!covers(b,radius))return false
    return coveredSpan(edges,l,offset-radius,p=>covers(p,radius))
  }
  const contains=(p:Point)=>covers(p,0)
  const clearPad=(p:GeomPad,d:number)=>{
    d+=offset
    const a=p.x-p.w/2,b=p.x+p.w/2,c=p.y-p.h/2,f=p.y+p.h/2
    const bounds=line(a,c,b,f),sides=[line(a,c,b,c),line(b,c,b,f),line(b,f,a,f),line(a,f,a,c)]
    return !inside(p)&&edges.every(e=>{
      if(p.shape==='ELLIPSE')return padLineDistance(p,e)>=d+e.loss
      if(separated(e,bounds,d+e.width/2))return true
      if(!e.arc)return padLineDistance(p,e)>=d
      return (e.x1<a||e.x1>b||e.y1<c||e.y1>f)&&sides.every(s=>clear(e,s,d))
    })
  }
  const clearLine=(l:GeomLine,d:number)=>{
    const axis={...l,width:0}
    return !inside({x:l.x1,y:l.y1})&&edges.every(e=>clear(e,axis,d+l.width/2+offset))
  }
  // A witness must fit a full neck-diameter disc on both pieces. Boundary contact alone is insufficient.
  function *witnesses(){
    for(const {x1,y1,x2,y2} of edges){
      const x=(x1+x2)/2,y=(y1+y2)/2,t=r/Math.hypot(x2-x1,y2-y1)
      if(!solid){yield {x:x1,y:y1};yield {x:x2,y:y2};yield {x,y}}
      else for(const sign of [-1,1])yield {x:x+sign*t*(y1-y2),y:y+sign*t*(x2-x1)}
    }
  }
  const bounds={left:Infinity,right:-Infinity,bottom:Infinity,top:-Infinity}
  for(const e of edges){
    bounds.left=Math.min(bounds.left,e.left-width/2);bounds.right=Math.max(bounds.right,e.right+width/2)
    bounds.bottom=Math.min(bounds.bottom,e.bottom-width/2);bounds.top=Math.max(bounds.top,e.top+width/2)
  }
  return {edges:offset?edges.map(e=>({...e,width})):edges,solid,r,offset,bounds,inside,contains,covers,clearPad,clearLine,projects,witnesses}
}

// The stroke cap covers the complete neck-wide section up to sqrt(R²-r²) beyond its endpoint.
// From there require a matching strip into a full disc on the solid. A single tangent is insufficient.
function spoke(stroke:Piece,plane:Piece,undrilled:(p:Point)=>boolean){
  const {r}=stroke
  for(const e of stroke.edges){
    const dx=e.x2-e.x1,dy=e.y2-e.y1,length=Math.hypot(dx,dy)
    const d=Math.sqrt((e.width/2)**2-r*r)
    for(const sign of [1,-1]){
      const u=sign*dx/length,v=sign*dy/length
      const x=(sign===1?e.x2:e.x1)+u*d,y=(sign===1?e.y2:e.y1)+v*d
      if(!undrilled({x,y}))continue
      if(plane.covers({x,y}))return true
      if(u&&v)continue
      const p={x:x+u*r,y:y+v*r}
      if(!plane.covers(p)||![{x,y},p].every(q=>[-r,0,r].every(t=>undrilled({x:q.x+v*t,y:q.y+u*t}))))continue
      // A copy of the entire strip within the undilated plane, translated by a single
      // offset vector, proves the actual strip lies within the circular outline.
      const pad:GeomPad={x:(x+p.x)/2+u*plane.offset,y:(y+p.y)/2+v*plane.offset,
        w:u?r:2*r,h:v?r:2*r,shape:'RECT',layerId:0,netName:'',num:''}
      if(plane.inside(pad)&&plane.edges.every(a=>a.right<=pad.x-pad.w/2+eps||a.left>=pad.x+pad.w/2-eps||
        a.top<=pad.y-pad.h/2+eps||a.bottom>=pad.y+pad.h/2-eps||padLineDistance(pad,{...a,width:0})>a.loss+eps))return true
    }
  }
  return false
}

export function copperContact(a:Piece,b:Piece,undrilled:(p:Point)=>boolean){
  const x=a.bounds,y=b.bounds
  if(x.left>y.right||x.right<y.left||x.bottom>y.top||x.top<y.bottom)return false
  if(a.solid!==b.solid&&spoke(a.solid?b:a,a.solid?a:b,undrilled))return true
  if(a.edges.length>b.edges.length)[a,b]=[b,a]
  for(const s of [a,b])for(const p of s.witnesses())if(a.covers(p)&&b.covers(p)&&undrilled(p))return true
  return false
}
