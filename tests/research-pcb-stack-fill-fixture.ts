import assert from 'node:assert/strict'
import type {Path} from '../src/agents/research/pcb-pour-geometry.ts'
import {box} from './research-pcb-stack-return-fixture.ts'

type Point={x:number,y:number}
type Via=Point & {net:string,diameter:number}
type Pad=Point & {net:string,layer:number,pad:Path}
type Bounds={minX:number,minY:number,maxX:number,maxY:number}
const tau=2*Math.PI
const distance=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y)

// For equal drill sizes, split at circle intersections and keep exposed arcs only.
// Clockwise cutouts run opposite to the outer copper contour.
function cutouts(holes:Point[],r:number){
  const arcs:{a:Point,b:Point,degrees:number}[]=[]
  for(const hole of holes){
    const angles=[0,Math.PI]
    for(const q of holes){
      const d=distance(q,hole)
      if(q===hole||d>=2*r)continue
      assert(d>0)
      const mid=Math.atan2(q.y-hole.y,q.x-hole.x),span=Math.acos(d/(2*r))
      for(const t of [mid-span,mid+span])angles.push((t+tau)%tau)
    }
    angles.sort((a,b)=>a-b).push(tau)
    const point=(t:number)=>({x:hole.x+r*Math.cos(t),y:hole.y+r*Math.sin(t)})
    for(let i=1;i<angles.length;i++){
      const a=angles[i],b=angles[i-1],mid=point((a+b)/2)
      if(a-b>1e-9&&!holes.some(q=>q!==hole&&distance(q,mid)<r))
        arcs.push({a:point(a),b:point(b),degrees:(b-a)*180/Math.PI})
    }
  }
  const rings:Path[]=[]
  while(arcs.length){
    const first=arcs.pop()!,ring:Path=[first.a.x,first.a.y]
    let arc=first
    for(;;){
      const closed=distance(arc.b,first.a)<1e-7,b=closed?first.a:arc.b
      ring.push('ARC',arc.degrees,b.x,b.y)
      if(closed)break
      const next=arcs.findIndex(q=>distance(q.a,b)<1e-7)
      assert(next>=0,'open cutout')
      arc=arcs.splice(next,1)[0]
    }
    rings.push(ring)
  }
  return rings
}

// Model only this fixture's rectangular pads, keepouts and isolated edge
// openings. All construction is in mil before conversion to SDK fill units.
export function systemFill(board:Bounds,net:string,pads:Pad[],vias:Via[],regions:Path[],omit:boolean){
  const inset=12+4,gap=10+4,holes=vias.filter(v=>v.net!==net)
  const left=board.minX+inset,right=board.maxX-inset,bottom=board.minY+inset,top=board.maxY-inset
  assert(holes.length&&holes.every(v=>v.diameter===holes[0].diameter))
  // SDK circular anti-pads include 0.1 mil beyond the nominal clearance.
  const r=holes[0].diameter/2+gap+0.1
  const outer:Path=[left,bottom],internal=new Set(holes)
  const keepouts=new Set(regions.map(([x,y,,u,,,v])=>{
    assert(typeof x==='number'&&typeof y==='number'&&typeof u==='number'&&typeof v==='number')
    return {left:x-5,right:u+5,bottom:y-5,top:v+5}
  }))
  // Traverse the outline counterclockwise in each edge's local coordinates.
  for(const [x,y,dx,dy,len] of [[left,bottom,1,0,right-left],[right,bottom,0,1,top-bottom],
    [right,top,-1,0,right-left],[left,top,0,-1,top-bottom]]){
    const cuts=holes.map(h=>({h,t:(h.x-x)*dx+(h.y-y)*dy,d:(h.y-y)*dx-(h.x-x)*dy}))
      .filter(c=>c.d<r).sort((a,b)=>a.t-b.t)
    for(const {h,t,d} of cuts){
      assert(d>=0&&internal.delete(h))
      const span=Math.sqrt(r*r-d*d)
      assert(t>span&&t+span<len)
      outer.push('L',x+dx*(t-span),y+dy*(t-span))
      // Clockwise along the exposed circle. When a keepout overlaps one
      // corner, follow its three exterior corners between the intersections.
      let start=Math.PI+Math.asin(d/r)
      const local=(u:number,v:number)=>[h.x+dx*u-dy*v,h.y+dy*u+dx*v]
      // Clip a neighbouring anti-pad at the two circle intersections. Both
      // visible arcs belong to this opening, not to separate copper rings.
      const adjacent=holes.filter(q=>q!==h&&distance(q,h)<2*r)
      assert(adjacent.length<=1)
      for(const q of adjacent){
        const u=(q.x-h.x)*dx+(q.y-h.y)*dy,v=(q.y-h.y)*dx-(q.x-h.x)*dy
        const angle=Math.atan2(v,u),half=Math.acos(distance(q,h)/(2*r))
        const enter=angle+half,exit=angle-half
        assert(d+v>r&&enter<start&&exit> -Math.asin(d/r)&&internal.delete(q))
        assert(holes.every(z=>z===h||z===q||distance(z,q)>2*r))
        outer.push('ARC',(enter-start)*180/Math.PI,...local(r*Math.cos(enter),r*Math.sin(enter)),
          'ARC',2*half*180/Math.PI-360,...local(r*Math.cos(exit),r*Math.sin(exit)))
        start=exit
      }
      for(const k of keepouts){
        const us=[k.left,k.right].map((a,i)=>(a-h.x)*dx+([k.bottom,k.top][i]-h.y)*dy)
        const vs=[k.bottom,k.top].map((b,i)=>(b-h.y)*dx-([k.left,k.right][i]-h.x)*dy)
        const l=Math.min(...us),b=Math.min(...vs),w=Math.max(...us),z=Math.max(...vs)
        if(l<=0||b<=0||Math.hypot(l,b)>=r)continue
        assert(w>r&&z>r)
        const entry=Math.acos(l/r),exit=Math.asin(b/r)
        outer.push('ARC',(entry-start)*180/Math.PI,...local(l,r*Math.sin(entry)),'L',...local(l,z))
        // An internal via can also open onto the far side of the same keepout.
        // Splice its exposed arc into that side, without emitting a second hole.
        const openings=[...internal].map(q=>({q,u:(q.x-h.x)*dx+(q.y-h.y)*dy,
          depth:(q.y-h.y)*dx-(q.x-h.x)*dy-z})).filter(o=>o.depth>=0&&o.depth<r&&o.u>l&&o.u<w)
        let cursor=l
        for(const {q,u,depth} of openings.sort((a,b)=>a.u-b.u)){
          const half=Math.sqrt(r*r-depth*depth)
          assert(u-half>cursor&&u+half<w&&internal.delete(q))
          outer.push('L',...local(u-half,z),'ARC',-180-2*Math.asin(depth/r)*180/Math.PI,...local(u+half,z))
          cursor=u+half
        }
        outer.push('L',...local(w,z),...local(w,b),...local(r*Math.cos(exit),b))
        start=exit
        keepouts.delete(k)
      }
      outer.push('ARC',(-Math.asin(d/r)-start)*180/Math.PI,x+dx*(t+span),y+dy*(t+span))
    }
    outer.push('L',x+dx*len,y+dy*len)
  }
  const inner=[...internal]
  if(omit){assert(inner.length);inner.shift()}
  const paths=[outer,...cutouts(inner,r)]
  for(const p of pads)if(p.layer===12&&p.net!==net){
    const [shape,w,h]=p.pad
    assert(shape==='RECT'&&typeof w==='number'&&typeof h==='number')
    paths.push(box(p.x-w/2-gap,p.y+h/2+gap,p.x+w/2+gap,p.y-h/2-gap))
  }
  for(const k of keepouts)paths.push(box(k.left,k.top,k.right,k.bottom))
  return paths.map(p=>p.map((v,i)=>typeof v==='number'&&p[i-1]!=='ARC'?v/10:v))
}
