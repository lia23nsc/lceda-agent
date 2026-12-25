import {pointSegmentDistance} from '../../kernel/checker/geometry.ts'
import {pathToSegs,type Pt} from '../../lceda/router.ts'
import {freeTrace,freeVia,landExit,type Area,type Copper,type Site,type Trace,type Via} from './pcb-route-check.ts'

type Layer=Trace['layer']
type Node={i:number,cost:number}
export type Reservation={pads:Site[],lines:Trace[],signal:boolean}
export type PlaneReference={ground:string,clearanceMil:number}
const moves=[[1,0],[0,1],[-1,0],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]]
const faces:Layer[]=[1,2]

// Min-heap as in the single-face router. Each search has its own queue and visit budget.
function queue(){
  const heap:Node[]=[]
  function push(item:Node){
    let k=heap.length
    while(k>0){const p=(k-1)>>1;if(heap[p].cost<=item.cost)break;heap[k]=heap[p];k=p}
    heap[k]=item
  }
  function pop(){
    const head=heap[0],tail=heap.pop()!
    if(heap.length){
      let i=0
      while(i*2+1<heap.length){
        let child=2*i+1
        if(child+1<heap.length&&heap[child+1].cost<heap[child].cost)child++
        if(heap[child].cost>=tail.cost)break
        heap[i]=heap[child];i=child
      }
      heap[i]=tail
    }
    return head
  }
  return {push,pop}
}

// Mix measured pad axes into the grid, so neither endpoint needs an unchecked snap segment.
function axis(min:number,n:number,step:number,a:number,b:number){
  const xs=Array.from({length:n},(_,i)=>min+i*step).filter(x=>Math.abs(x-a)>0.02&&Math.abs(x-b)>0.02)
  return [...new Set([...xs,a,b])].sort((a,b)=>a-b)
}

// Keep each constrained land's straight escape open for its own net. The
// temporary lines participate in clearance checks only, never in the result.
function protectExits(area:Area,c:Copper,net:string):Copper{
  if(!area.bodies.length)return c
  const lines=[...c.lines]
  for(const body of area.bodies)for(const p of body.ports){
    if(p.net===net)continue
    const pad=area.pads.find(a=>a.x===p.x&&a.y===p.y&&a.netName===p.net&&a.layerId===1)
    if(!pad)continue
    const width=area.width(p.net),run=p.sign*((p.vertical?pad.h:pad.w)/2+width/2+area.r.stepMil)
    lines.push({net:p.net,layer:1,width,x1:p.x,y1:p.y,x2:p.x+(p.vertical?0:run),y2:p.y+(p.vertical?run:0)})
  }
  return {lines,vias:c.vias}
}

/** Multi-source A* over physical faces. Only through holes are eligible for a transition. */
export function connect(area:Area,c:Copper,from:Site,to:Site,local:boolean,reserve?:Reservation,plane?:PlaneReference):Copper|undefined{
  const {cols,rows,b,r,pads}=area,net=from.netName,width=area.width(net),step=r.stepMil
  c=protectExits(area,c,net)
  const via=(x:number,y:number):Via=>({x,y,net,diameter:r.viaDiameterMil,hole:r.viaHoleMil})
  const segments=(pts:Pt[],layer:Layer)=>pathToSegs(pts,net).map(l=>({...l,width,layer}))
  const legal=(p:Site,layer:Layer)=>p.layerId===layer||p.layerId===12
  const direct=reserve?{...area,pads:[...pads,...reserve.pads]}:area
  const avoid=reserve?{...c,lines:[...c.lines,...reserve.lines]}:c
  const dx=to.x-from.x,dy=to.y-from.y
  for(const layer of faces)if(legal(from,layer)&&legal(to,layer)){
    if(!dx||!dy){
      const lines=segments([from,to],layer)
      if(lines.every(l=>freeTrace(direct,avoid,l)))return {lines,vias:[]}
    }
    for(const horizontal of [true,false]){
      const d=Math.max(0,Math.min(Math.abs(dx)-(horizontal?from.w:to.w)/2-width/2,
        Math.abs(dy)-(horizontal?to.h:from.h)/2-width/2))
      const x=horizontal?to.x:from.x,y=horizontal?from.y:to.y,u=Math.sign(dx)*d,v=Math.sign(dy)*d
      const turns=horizontal?[{x:x-u,y},{x,y:y+v}]:[{x,y:y-v},{x:x+u,y}]
      const points=[from,...(d>0?turns:[{x,y}]),to]
      const lines=segments(points,layer)
      if(lines.every(l=>freeTrace(direct,avoid,l)))return {lines,vias:[]}
    }
  }
  const xs=axis(b.minX,cols,step,from.x,to.x),ys=axis(b.minY,rows,step,from.y,to.y)
  const w=xs.length,h=ys.length,n=w*h,size=n*faces.length
  const blocked=new Uint8Array(size),noVia=new Uint8Array(n),axial=new Uint8Array(size)
  const risk=reserve?new Uint8Array(size):undefined
  const dist=new Float64Array(size).fill(Infinity),previous=new Int32Array(size).fill(-1),seen=new Uint8Array(size)
  const range=(a:number[],v:number,d:number)=>[a.findIndex(x=>x>=v-d),a.findLastIndex(x=>x<=v+d)]
  function paint(x:number,y:number,rx:number,ry:number,fn:(i:number,x:number,y:number)=>void){
    const [left,right]=range(xs,x,rx),[bottom,top]=range(ys,y,ry)
    if(left<0||bottom<0)return
    for(let j=bottom;j<=top;j++)for(let i=left;i<=right;i++)fn(j*w+i,xs[i],ys[j])
  }
  const space=r.clearanceMil+width/2+0.05,hole=r.clearanceMil+r.viaDiameterMil/2+0.05
  const margin=Math.max(hole,space)
  // Reserve the reference copper both when placing a via and when routing past one.
  // Allow for the 0.1 mil anti-pad expansion in addition to grid tolerance.
  const reference=plane&&net!==plane.ground?plane:undefined
  const viaMargin=reference?Math.max(hole,reference.clearanceMil+r.viaDiameterMil/2+0.15):hole
  for(const body of area.bodies)paint(body.x,body.y,body.w/2+margin,body.h/2+margin,(i,x,y)=>{
    const d=Math.max(Math.abs(x-body.x)-body.w/2,Math.abs(y-body.y)-body.h/2)
    if(d<=r.viaDiameterMil/2)noVia[i]=1
    // The reference cutout extends 1 mil past the body after the pour stroke.
    if(reference&&d<=width/2+1.05)blocked[i+n]=1
    if(d<=width/2){
      blocked[i+n]=1
      if(!landExit(body,net,width,x,y))blocked[i]=1
    }
  })
  for(const [index,p] of direct.pads.entries())paint(p.x,p.y,p.w/2+margin,p.h/2+margin,(i,x,y)=>{
    const u=Math.abs(p.x-x)-p.w/2,v=Math.abs(p.y-y)-p.h/2
    if(index>=pads.length&&risk){
      if(Math.max(u,v)<space)for(const l of faces)if(p.all||p.layerId===l)risk[i+(l-1)*n]=1
      return
    }
    if(Math.max(u,v)<hole)noVia[i]=1
    for(const l of faces)if(p.all||p.layerId===l){
      const k=i+(l-1)*n
      if(p.netName!==net){if(Math.max(u,v)<space)blocked[k]=1}
      else if(Math.max(u,v)<width/2+0.05){
        axial[k]=1
        if(x!==p.x&&y!==p.y)blocked[k]=1
      }
    }
  })
  for(const [index,t] of avoid.lines.entries())if(t.net!==net){
    const keepVia=t.net===plane?.ground?hole:viaMargin
    const {x1,y1,x2,y2}=t,rx=Math.abs(x1-x2)/2,ry=Math.abs(y1-y2)/2,d=Math.max(margin,keepVia)+t.width/2
    paint((x1+x2)/2,(y1+y2)/2,rx+d,ry+d,(i,x,y)=>{
      const gap=pointSegmentDistance(x,y,x1,y1,x2,y2)-t.width/2
      if(index>=c.lines.length&&reserve&&risk){
        const k=i+(t.layer-1)*n
        const end=!reserve.signal&&Math.min(Math.hypot(x-x1,y-y1),Math.hypot(x-x2,y-y2))<space+t.width/2
        if(gap<space)risk[k]=Math.max(risk[k],end?2:1)
        return
      }
      if(gap<keepVia)noVia[i]=1
      if(gap<space)blocked[i+(t.layer-1)*n]=1
    })
  }
  // A through-via cuts the inner reference on both faces. The plane's own
  // ground vias don't have anti-pads. Actual coverage is verified after pour.
  const planeSpace=plane&&net!==plane.ground?Math.max(space,plane.clearanceMil+width/2+0.05):space
  const radius=Math.max(margin,planeSpace)
  for(const v of c.vias)paint(v.x,v.y,radius+v.diameter/2,radius+v.diameter/2,(i,x,y)=>{
    const gap=Math.hypot(x-v.x,y-v.y)-v.diameter/2
    if(gap<hole)noVia[i]=1
    if(v.net!==net&&gap<(v.net===plane?.ground?space:planeSpace))blocked[i]=blocked[i+n]=1
  })
  const start=ys.indexOf(from.y)*w+xs.indexOf(from.x),goal=ys.indexOf(to.y)*w+xs.indexOf(to.x)
  const layer=(i:number)=>faces[Math.floor(i/n)],point=(i:number)=>({x:xs[i%w],y:ys[Math.floor((i%n)/w)]})
  const q=queue()
  function offer(i:number,parent:number,d:number){
    // Keep true obstacles hard. A projection conflict is a search cost only. The measured
    // reference copper must still pass the independent return-path gate after pouring.
    if(parent>=0&&risk?.[i]){
      d+=step*(reserve!.signal?8:32*risk[i])
      if(previous[parent]!==-1&&i-parent!==parent-previous[parent])d+=step*8
    }
    if(seen[i]||blocked[i]||d>=dist[i])return
    const {x,y}=point(i)
    if(!area.inside(x,y,width/2))return
    dist[i]=d;previous[i]=parent
    q.push({i,cost:d+Math.hypot(x-to.x,y-to.y)})
  }
  for(const l of faces)if(legal(from,l))offer(start+(l-1)*n,-1,0)
  for(let visits=0;visits<Math.min(size,300_000);){
    const item=q.pop()
    if(!item)break
    const {i}=item
    if(seen[i])continue
    visits++;seen[i]=1
    if(i%n===goal&&legal(to,layer(i))){
      const nodes:number[]=[]
      for(let k=i;k!==-1;k=previous[k])nodes.push(k)
      const result:Copper={lines:[],vias:[]}
      for(let j=0;j<nodes.length-1;){
        const a=nodes[j],p=point(a)
        if(layer(a)!==layer(nodes[j+1])){
          const v=via(p.x,p.y)
          if(!freeVia(area,c,v)||!freeVia(area,result,v))return
          result.vias.push(v);j++;continue
        }
        const stride=nodes[j+1]-a
        while(j+1<nodes.length&&nodes[j+1]-nodes[j]===stride)j++
        const [trace]=segments([p,point(nodes[j])],layer(a))
        if(!freeTrace(area,c,trace))return
        result.lines.push(trace)
      }
      return result
    }
    const col=i%w,row=Math.floor((i%n)/w),p=point(i)
    for(const [u,v] of moves){
      const k=i+u+v*w
      if(col+u<0||col+u>=w||row+v<0||row+v>=h||blocked[k]||seen[k])continue
      const dx=xs[col+u]-p.x,dy=ys[row+v]-p.y
      if(u&&v&&(axial[k]||axial[i]||blocked[i+u]||blocked[i+v*w]||Math.abs(Math.abs(dx)-Math.abs(dy))>1e-7))continue
      const turn=previous[i]!==-1&&i-previous[i]!==k-i?step*2:0
      offer(k,i,dist[i]+Math.hypot(dx,dy)+turn)
    }
    if(!local&&!noVia[i%n]&&area.inside(p.x,p.y,r.viaDiameterMil/2))offer(i<n?i+n:i-n,i,dist[i]+r.viaDiameterMil*(reserve?.signal?20:4))
  }
}
