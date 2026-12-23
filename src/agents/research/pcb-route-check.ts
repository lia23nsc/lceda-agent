import assert from 'node:assert/strict'
import {lineLineDistance,mil2mm,padDistance,padLineDistance,pointSegmentDistance,type GeomPad} from '../../kernel/checker/geometry.ts'
import {inspectExits} from '../../kernel/layout/pad-exits.ts'
import {auditPcbPart} from './pcb-transfer.ts'
import {requiresPairRouting} from './pcb-differential.ts'
import {sensorBody,type Placement,type PlacementInput} from './pcb-placement.ts'
import {reject,type Gate} from './fact.ts'

export type Trace={net:string,layer:1|2,width:number,x1:number,y1:number,x2:number,y2:number}
export type Via={net:string,x:number,y:number,diameter:number,hole:number}
export type Copper={lines:Trace[],vias:Via[]}
export type RouteRules={signalMil:number,powerMil:number,groundMil:number,clearanceMil:number,edgeMil:number,
  viaDiameterMil:number,viaHoleMil:number,stepMil:number}
export type RouteInput={placement:Placement,board:PlacementInput['board'],rules:RouteRules,repair?:{prior:Copper,nets:string[]}}
export type RoutePlan=Copper & {loops:(Placement['capacitors'][number] & {powerMm:number,returnMm:number})[],
  exits:ReturnType<typeof inspectExits>,rerouted:string[]}
export type Site=GeomPad & {all:boolean}
export type Area=ReturnType<typeof routeArea>
const positive=(n:number)=>Number.isFinite(n)&&n>0
const gap=1e-7
const noise=1e-12

// The SDK can report 689.6 mil as 689.6000000000001. Do not round arbitrary measured coordinates.
export function routeCoordinate(v:number){
  assert(Number.isFinite(v))
  const near=Number(v.toFixed(9))||0
  return Math.abs(v-near)<=noise?near:v
}
const traceCoordinates=(t:Trace)=>({...t,x1:routeCoordinate(t.x1),y1:routeCoordinate(t.y1),x2:routeCoordinate(t.x2),y2:routeCoordinate(t.y2)})

/** Geometry is in native mil. An unconnected EP also excludes opposite-face tracks. */
export function routeArea({placement,board:b,rules:r,repair}:RouteInput){
  const {snapshot:s,keepouts,capacitors}=placement
  assert.deepEqual(s.layers,{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null})
  assert(s.unit==='mil'&&s.projectId&&s.schematicUuid&&s.pcbUuid&&[b.minX,b.minY,b.maxX,b.maxY].every(Number.isFinite))
  assert([r.signalMil,r.powerMil,r.groundMil,r.clearanceMil,r.edgeMil,r.viaDiameterMil,r.viaHoleMil,r.stepMil,
    b.maxBypassMm,b.maxX-b.minX,b.maxY-b.minY].every(positive)&&r.viaHoleMil<r.viaDiameterMil)
  const cols=Math.ceil((b.maxX-b.minX)/r.stepMil),rows=Math.ceil((b.maxY-b.minY)/r.stepMil)
  assert(cols*rows<=1_000_000&&capacitors.length&&new Set(keepouts).size===keepouts.length)
  const sites=new Map<string,Site>(),nets=new Map<string,Site[]>()
  const bodies=Array.from(new Set(placement.thermal.map(t=>t.sensor)),ref=>sensorBody(s.parts.find(p=>p.ref===ref)!))
  for(const p of s.parts){
    auditPcbPart(p)
    for(const a of p.pads){
      const num=p.ref+'.'+a.number,[w,h]=a.rotation%180?[a.h,a.w]:[a.w,a.h]
      const pad:Site={num,w,h,x:a.x,y:a.y,shape:'RECT',layerId:a.layer,netName:a.net,all:a.layer===12||keepouts.includes(num)}
      assert(!sites.has(num)&&Math.min(a.x-w/2-b.minX,b.maxX-a.x-w/2,a.y-h/2-b.minY,b.maxY-a.y-h/2)>=r.edgeMil)
      assert(bodies.every(body=>body.num===p.ref||padDistance(body,pad)>gap))
      for(const z of sites.values())if((z.all||pad.all||z.layerId===pad.layerId)&&(!a.net||z.netName!==a.net))
        assert(padDistance(z,pad)>=r.clearanceMil-gap)
      sites.set(num,pad)
      if(a.net)nets.set(a.net,[...nets.get(a.net)??[],pad])
    }
  }
  assert(keepouts.every(pin=>sites.get(pin)?.netName==='')&&[...nets.values()].every(ps=>ps.length>=2))
  assert(!requiresPairRouting(nets.keys()),'Differential routing required')
  const power=new Set<string>(),ground=new Set<string>()
  for(const c of capacitors){
    const {powerPins:a,returnPins:z,supply,ground:g}=c
    assert(a.length===2&&z.length===2&&a[0]!==a[1]&&supply&&g&&c.maxMm&&positive(c.maxMm))
    assert(a.every((n,i)=>sites.get(n)?.netName===supply&&sites.get(z[i])?.netName===g&&
      n.split('.')[0]===z[i].split('.')[0]&&sites.get(n)?.layerId===1&&sites.get(z[i])?.layerId===1))
    power.add(supply);ground.add(g)
  }
  assert(![...power].some(n=>ground.has(n)))
  if(repair)assert(repair.nets.length&&new Set(repair.nets).size===repair.nets.length&&repair.nets.every(n=>nets.has(n)))
  const width=(net:string)=>ground.has(net)?r.groundMil:power.has(net)?r.powerMil:r.signalMil
  const inside=(x:number,y:number,radius:number)=>Math.min(x-b.minX,b.maxX-x,y-b.minY,b.maxY-y)>=r.edgeMil+radius-gap
  return {b,r,cols,rows,nets,sites,pads:[...sites.values()],bodies,inside,width}
}

const line=(l:Trace)=>({...l,netName:l.net,layerId:l.layer})
const toVia=(v:Via,l:Trace)=>pointSegmentDistance(v.x,v.y,l.x1,l.y1,l.x2,l.y2)-(v.diameter+l.width)/2
export function freeVia({inside,pads,bodies,r}:Area,c:Copper,v:Via){
  const cut={x1:v.x,y1:v.y,x2:v.x,y2:v.y,layerId:12,netName:v.net,width:v.diameter},d=r.clearanceMil-gap
  return inside(v.x,v.y,v.diameter/2)&&pads.every(p=>padLineDistance(p,cut)>=d)&&bodies.every(b=>padLineDistance(b,cut)>gap)&&
    c.lines.every(l=>l.net===v.net||toVia(v,l)>=d)&&
    c.vias.every(a=>Math.hypot(v.x-a.x,v.y-a.y)>=(a.diameter+v.diameter)/2+d)
}

// Within the forbidden body only a top-side stroke completely contained by its own land is allowed.
export function landExit(body:ReturnType<typeof sensorBody>,net:string,width:number,x:number,y:number,u=x,v=y){
  return body.ports.some(p=>p.net===net&&width<=p.width&&(p.vertical?
    x===p.x&&u===p.x&&p.sign*(y-p.y)>=0&&p.sign*(v-p.y)>=0:
    y===p.y&&v===p.y&&p.sign*(x-p.x)>=0&&p.sign*(u-p.x)>=0))
}

export function freeTrace({inside,pads,bodies,r}:Area,c:Copper,l:Trace){
  const {x1,y1,x2,y2,layer,width,net}=l,d=r.clearanceMil-gap,geom=line(l)
  const dx=Math.abs(x1-x2),dy=Math.abs(y1-y2),diagonal=Math.min(dx,dy)>0.01
  if(!inside(x1,y1,width/2)||!inside(x2,y2,width/2)||Math.max(dx,dy)<=0.01||diagonal&&Math.abs(dx-dy)>0.01)return false
  for(const b of bodies)if(padLineDistance(b,geom)<=gap&&(layer!==1||!landExit(b,net,width,x1,y1,x2,y2)))return false
  for(const p of pads){
    if(!p.all&&p.layerId!==layer)continue
    if(p.netName===net){
      const offCenter=dx>dy?Math.abs(p.y-y1):Math.abs(p.x-x1)
      if((diagonal||offCenter>0.01)&&padLineDistance(p,{...geom,width:0})<=0.01)return false
    }else if(padLineDistance(p,geom)<d)return false
  }
  return c.lines.every(a=>a.net===net||a.layer!==layer||lineLineDistance(line(a),geom)>=d)&&
    c.vias.every(v=>v.net===net||toVia(v,l)>=d)
}

// A tree can reuse part of an existing track. Emit a single segment between each pair of junctions.
export function splitBranches(lines:Trace[]){
  const unique=new Map<string,Trace>(),tracks=lines.map(traceCoordinates)
  const cuts=tracks.map(t=>[[t.x1,t.y1],[t.x2,t.y2]])
  const interior=(t:Trace,x:number,y:number)=>Math.min(Math.hypot(x-t.x1,y-t.y1),Math.hypot(x-t.x2,y-t.y2))>noise&&
    pointSegmentDistance(x,y,t.x1,t.y1,t.x2,t.y2)<=noise
  for(const [i,a] of tracks.entries())for(let j=i+1;j<tracks.length;j++){
    const b=tracks[j]
    if(a.layer!==b.layer||a.net!==b.net)continue
    // Endpoints cover tees and collinear overlap. An internal crossing needs the same new vertex on both tracks.
    for(const [x,y] of [[a.x1,a.y1],[a.x2,a.y2]])if(interior(b,x,y))cuts[j].push([x,y])
    for(const [x,y] of [[b.x1,b.y1],[b.x2,b.y2]])if(interior(a,x,y))cuts[i].push([x,y])
    const dx=a.x2-a.x1,dy=a.y2-a.y1,u=b.x2-b.x1,v=b.y2-b.y1,det=dx*v-dy*u
    if(!det)continue
    const k=((b.x1-a.x1)*v-(b.y1-a.y1)*u)/det
    if(!(k>0&&k<1))continue
    const x=routeCoordinate(a.x1+k*dx),y=routeCoordinate(a.y1+k*dy)
    if(interior(a,x,y)&&interior(b,x,y)){
      cuts[i].push([x,y]);cuts[j].push([x,y])
    }
  }
  for(const [index,t] of tracks.entries()){
    const distance=([x,y]:number[])=>Math.hypot(t.x1-x,t.y1-y)
    const path=cuts[index].sort((a,b)=>distance(a)-distance(b))
    for(let i=1;i<path.length;i++){
      const [x1,y1]=path[i-1],[x2,y2]=path[i]
      if(x1===x2&&y1===y2)continue
      const key=JSON.stringify([t.net,t.layer,...[path[i-1],path[i]].sort()])
      if(unique.has(key))assert.equal(unique.get(key)!.width,t.width)
      else unique.set(key,{...t,x1,y1,x2,y2})
    }
  }
  return [...unique.values()]
}

// Rebuild connectivity from measured segment ends. Only plated holes can join faces.
function graph(pads:Site[],c:Copper){
  const net=pads[0].netName,edges=new Map<string,Map<string,number>>()
  const terminals=new Set<string>()
  const key=(x:number,y:number,l:number)=>`${l}/${routeCoordinate(x)}/${routeCoordinate(y)}`
  function link(a:string,b:string,d:number){
    if(!edges.has(a))edges.set(a,new Map())
    edges.get(a)!.set(b,d)
  }
  for(const t of c.lines)if(t.net===net){
    const a=key(t.x1,t.y1,t.layer),b=key(t.x2,t.y2,t.layer),d=Math.hypot(t.x1-t.x2,t.y1-t.y2)
    assert(!edges.get(a)?.has(b));link(a,b,d);link(b,a,d)
  }
  for(const p of [...pads,...c.vias.filter(v=>v.net===net)]){
    const a=key(p.x,p.y,1),b=key(p.x,p.y,2)
    if('num' in p){
      assert(p.layerId===12?edges.has(a)||edges.has(b):edges.has(p.layerId===1?a:b))
      if(p.layerId!==2)terminals.add(a)
      if(p.layerId!==1)terminals.add(b)
    }
    else assert(edges.has(a)&&edges.has(b))
    if(!('num' in p)||p.layerId===12){link(a,b,0);link(b,a,0)}
  }
  const seen=new Set([edges.keys().next().value!])
  for(const k of seen)for(const n of edges.get(k)!.keys())seen.add(n)
  assert(seen.size===edges.size&&[...edges].every(([k,ns])=>ns.size>1||terminals.has(k)))
  return (a:Site,b:Site)=>{
    const start=key(a.x,a.y,1),goal=key(b.x,b.y,1),length=new Map([[start,0]]),pending=new Set([start])
    for(const k of pending){
      pending.delete(k)
      for(const [n,d] of edges.get(k)!)if(d>0&&length.get(k)!+d<(length.get(n)??Infinity)){
        length.set(n,length.get(k)!+d);pending.add(n)
      }
    }
    return mil2mm(length.get(goal)??Infinity)
  }
}

/** Recheck observed copper independently. The SDK caller first confirms board identity and through-via type. */
export function verifyRoutes(input:RouteInput,actual:Copper):Gate<RoutePlan>{
  let path='/routes'
  try{
    const area=routeArea(input),{nets,sites,pads,r}=area,c:Copper={lines:[],vias:[]}
    for(const raw of actual.lines){
      path='/routes/lines/'+c.lines.length
      const t=traceCoordinates(raw)
      assert(nets.has(t.net)&&[1,2].includes(t.layer)&&t.width===area.width(t.net)&&freeTrace(area,c,t));c.lines.push(t)
    }
    for(const raw of actual.vias){
      path='/routes/vias/'+c.vias.length
      const v={...raw,x:routeCoordinate(raw.x),y:routeCoordinate(raw.y)}
      assert(nets.has(v.net)&&v.diameter===r.viaDiameterMil&&v.hole===r.viaHoleMil&&freeVia(area,c,v));c.vias.push(v)
    }
    path='/routes/exits'
    assert.deepEqual(splitBranches(c.lines),c.lines)
    const exits=inspectExits(pads.map(p=>({...p,net:p.netName,layer:p.layerId,angle:0})),c.lines)
    assert(!exits.unknown&&!exits.diagonal.length)
    const distances=new Map<string,ReturnType<typeof graph>>()
    for(const [name,ps] of nets){path='/routes/nets/'+name;distances.set(name,graph(ps,c))}
    const loops=input.placement.capacitors.map(cap=>{
      path='/routes/loops/'+cap.powerPins[1]
      const length=(net:string,pins:string[])=>distances.get(net)!(sites.get(pins[0])!,sites.get(pins[1])!)
      const powerMm=length(cap.supply,cap.powerPins),returnMm=length(cap.ground,cap.returnPins)
      assert(Math.max(powerMm,returnMm)<=Math.min(cap.maxMm!,input.board.maxBypassMm))
      return {...cap,powerMm,returnMm}
    })
    return {ok:true,value:{...c,loops,exits,rerouted:[...input.repair?.nets??[]]},warnings:[]}
  }catch{return reject('ROUTE_UNVERIFIED',path,'proposal','核对线宽、间距、禁铜、直出、通孔、逐网连通及供电与回流铜长')}
}
