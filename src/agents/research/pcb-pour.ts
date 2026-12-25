import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {pieces,readContour,type Path,type Piece,type PourFill} from './pcb-pour-geometry.ts'
export {signalProjections} from './pcb-return.ts'
import {pourClearanceMil,projectionRuns,signalProjections,witnessReturn,type ReturnWitness} from './pcb-return.ts'
import {routeArea,routeCoordinate,type Area,type Via} from './pcb-route-check.ts'
import {inspectRoute,type RoutedBoard} from './pcb-route-run.ts'
import {planStitches,verifyStitchCopper} from './pcb-stitch.ts'

export type PourPolicy={minNeckMil:number,maxReturnMil:number,maxDetourMil?:number}
type Layer=1|2
type Polygon={name:string,layer:Layer,source:Path,lineWidth:number}
type Plan={pours:(Polygon & {net:string,fillMethod:string,preserveSilos:boolean,priority:number})[],
  regions:(Polygon & {rules:number[]})[],stitches:Via[]}
export type PourObservation={pours:(Plan['pours'][number] & {id:string})[],regions:(Omit<Plan['regions'][number],'name'> & {id:string,name?:string})[],
  poured:{id:string,parent:string,layer:Layer,fills:PourFill[]}[],heat:{id:string,connection:string|null}[]}
export type GroundReport={net:string,solids:number,strokes:number,signals:number,excluded:number,
  detours?:(ReturnWitness & {lines:string[],layer:number,width:number})[],
  returns:{via:string,ground:string,distanceMil:number}[]}
export type GroundedBoard=RoutedBoard & {ground:{policy:PourPolicy,observation:PourObservation,report:GroundReport,stitches:RoutedBoard['vias']}}
const faces=[1,2] as const
const eps=1e-7

function inspect(r:RoutedBoard,{minNeckMil,maxReturnMil,maxDetourMil=0}:PourPolicy){
  const {placed,lines,vias,rules,route}=r
  assert(r.drc===true&&r.ratlines===0&&[minNeckMil,maxReturnMil].every(n=>Number.isFinite(n)&&n>eps))
  assert(minNeckMil<=rules.groundMil)
  assert(Number.isFinite(maxDetourMil)&&maxDetourMil>=0&&maxDetourMil<=maxReturnMil)
  inspectRoute(placed,rules,route,{lines,vias},lines.map(l=>l.id),vias.map(v=>v.id))
  const input={placement:placed.placement,board:placed.request.board,rules},area=routeArea(input)
  const ground=new Set(placed.placement.capacitors.map(c=>c.ground));assert(ground.size===1)
  const net=[...ground][0],{minX,minY,maxX,maxY}=area.b,d=rules.edgeMil
  // Ground drills may cross the pour boundary. Their continuous plated annuli must carry the neck.
  const pads=placed.placement.snapshot.parts.flatMap(p=>p.pads)
  const links=[...pads.filter(p=>p.net===net&&p.hole),...vias.filter(v=>v.net===net)]
  for(const p of links)assert((('diameter' in p?p.diameter:Math.min(p.w,p.h))-p.hole!)/2>=minNeckMil)
  const missing=vias.some(v=>v.net!==net&&!links.some(a=>Math.hypot(a.x-v.x,a.y-v.y)<=maxReturnMil))
  const stitches:Via[]=[]
  if(missing){
    const result=planStitches(input,route,{minNeckMil,maxReturnMil})
    assert(result.ok);stitches.push(...result.value.added)
  }
  const box=(x:number,y:number,u:number,v:number)=>[x,y,'L',u,y,u,v,x,v,x,y]
  const source=box(minX+d,minY+d,maxX-d,maxY-d)
  const pours=faces.map(layer=>({name:'return-'+layer,layer,source,net,fillMethod:'solid',preserveSilos:false,
    priority:0,lineWidth:Math.max(rules.signalMil,minNeckMil)}))
  // Both faces exclude the maximum sensor envelope, including any unused exposed pad.
  const regions=area.bodies.flatMap(({x,y,w,h,num})=>faces.map(layer=>({name:'keep-'+num+'-'+layer,layer,
    source:box(x-w/2,y-h/2,x+w/2,y+h/2),lineWidth:rules.signalMil,rules:[7]})))
  return {area,net,input,plan:{pours,regions,stitches}}
}

export function planGround(board:RoutedBoard,policy:PourPolicy):Gate<Plan>{
  try{return {ok:true,value:inspect(board,policy).plan,warnings:[]}}
  catch{return reject('PCB_POUR_UNVERIFIED','/pcb/pour/plan','proposal','需已核准双层布线、唯一回流网、铜颈和回流距离')}
}

export function verifyPadConnections(board:Pick<RoutedBoard,'placed'>,net:string|readonly string[],heat:PourObservation['heat']){
  const pads=board.placed.placement.snapshot.parts.flatMap(p=>p.pads)
  const nets=typeof net==='string'?[net]:net
  assert.deepEqual(heat.map(a=>a.id).sort(),pads.filter(p=>nets.includes(p.net)).map(p=>p.id).sort())
  assert(heat.every(h=>h.connection===null||h.connection==='Direct-connected'||h.connection==='Divergent'))
}

// The measured SDK profile reports zero on solids, but the artwork strokes every ring
// with a circular 8 mil aperture. Require the matching inset on all four sides of both
// layers. The fabrication gate must independently match every Gerber perimeter.
export function verifyPourOutlines(o:PourObservation){
  if(!o.poured.some(p=>p.id===p.parent)){
    assert(o.poured.every(p=>p.fills.every(f=>!f.fill||f.lineWidth===0)))
    return false
  }
  assert(o.poured.length===2&&o.pours.length===2)
  for(const layer of faces){
    const p=o.poured.find(p=>p.layer===layer),owner=o.pours.find(p=>p.layer===layer)
    assert(owner&&owner.lineWidth===0.2&&p&&p.parent===owner.id&&p.id===owner.id)
    assert(p.fills.some(f=>!f.fill)&&p.fills.every(f=>f.lineWidth===(f.fill?8:10)))
    const [x,y,,,,u,v]=owner.source
    assert([x,y,u,v].every(Number.isFinite))
    const inset=[Infinity,Infinity,Infinity,Infinity]
    for(const f of p.fills)if(f.fill)for(const path of f.path)for(const a of readContour(path)){
      const gaps=[a.x-Number(x),a.y-Number(y),Number(u)-a.x,Number(v)-a.y]
      for(let i=0;i<4;i++)inset[i]=Math.min(inset[i],gaps[i])
    }
    assert(inset.every(d=>Math.abs(d-4)<eps))
  }
  return true
}

// The SDK may reverse the rectangle, use a 0.2 mil display outline and omit the region name.
type Boundary=Omit<Polygon,'layer'> & {layer:number}
export function boundaries(expected:Boundary[],observed:(Omit<Boundary,'name'> & {name?:string,id:string})[]){
  const remaining=new Set(observed);assert(remaining.size===observed.length&&remaining.size===expected.length)
  return expected.map(q=>{
    const [x,y,,u,,,v]=q.source,region='rules' in q
    const reverse=[x,y,'L',x,v,u,v,u,y,x,y]
    const matches=[q.source,reverse].flatMap(source=>[source,source.map(n=>typeof n==='number'?Number(n.toFixed(4)):n)])
    const found=observed.filter(p=>p.layer===q.layer&&matches.some(s=>s.length===p.source.length&&s.every((a,i)=>a===p.source[i])))
    assert(found.length===1&&remaining.delete(found[0]))
    const {id,name,lineWidth,source,...rest}=found[0]
    assert(name===q.name||name===q.name.toUpperCase()||region&&name===undefined)
    assert(lineWidth===q.lineWidth||lineWidth===0.2)
    if(region)assert(source[0]<=x&&source[1]<=y&&source[5]>=u&&source[6]>=v)
    assert.deepEqual({...rest,name:q.name,lineWidth:q.lineWidth,source:q.source},q)
    return id
  })
}

// Confirm measured copper stays clear even when the entire foreign feature lies inside a solid.
function checkClearance(a:Area,board:RoutedBoard,net:string,layer:Layer,p:Piece,obrounds:Set<string>,sdk:boolean){
  const d=Math.max(a.r.clearanceMil,sdk?pourClearanceMil:0)-eps
  assert(p.edges.every(e=>a.inside(e.x1,e.y1,e.width/2)&&a.inside(e.x2,e.y2,e.width/2)))
  assert(a.bodies.every(s=>p.clearPad(s,eps)))
  for(const s of a.pads)if(s.netName!==net&&(s.all||s.layerId===layer)){
    if(obrounds.has(s.num)){
      const width=Math.min(s.w,s.h),dx=(s.w-width)/2,dy=(s.h-width)/2
      assert(p.clearLine({x1:s.x-dx,y1:s.y-dy,x2:s.x+dx,y2:s.y+dy,width,netName:s.netName,layerId:layer},d))
    }else assert(p.clearPad(s,d))
  }
  for(const l of board.lines)if(l.net!==net&&l.layer===layer)assert(p.clearLine({...l,netName:l.net,layerId:layer},d))
  for(const v of board.vias)if(v.net!==net)assert(p.clearLine({x1:v.x,y1:v.y,x2:v.x,y2:v.y,width:v.diameter,netName:v.net,layerId:layer},d))
}

function projections(area:Area,board:RoutedBoard,net:string,policy:PourPolicy,surfaces:Map<Layer,Piece[]>,vias:RoutedBoard['vias'],sdk:boolean){
  const pads=board.placed.placement.snapshot.parts.flatMap(p=>p.pads)
  const holes=[...vias,...pads.flatMap(p=>p.hole?[{x:p.x,y:p.y,hole:p.hole}]:[])]
  const segments=signalProjections(area,board,net,policy.minNeckMil,sdk?surfaces:undefined),missing=new Set(segments.map(s=>s.l.net))
  const budget=policy.maxDetourMil??0,spent=new Map<string,number>(),detours:NonNullable<GroundReport['detours']>=[]
  const reference=sdk?{board:{...board,vias},net}:undefined
  let signals=0
  for(const {lines,projected} of projectionRuns(board,segments)){
    const [l]=lines
    const witness=witnessReturn(projected,surfaces,holes,budget,reference)
    // SDK line splits must not reset the extra length budget for this net.
    const used=spent.get(l.net)??0
    if(!witness||used+witness.extraMil>budget)return {failed:board.lines.indexOf(l)}
    if(witness.extraMil){
      spent.set(l.net,used+witness.extraMil)
      detours.push({lines:lines.map(l=>l.id),layer:projected.layerId,width:projected.width,...witness})
    }
    missing.delete(l.net);signals+=lines.length
  }
  if(missing.size)return {failed:board.lines.findIndex(l=>missing.has(l.net))}
  return {signals,excluded:segments.length-signals,...(detours.length?{detours}:{})}
}

/** Depend on the actual Poured child objects. A requested boundary or DRC pass alone is not fill evidence. */
export function verifyGround(board:RoutedBoard|GroundedBoard,policy:PourPolicy,o:PourObservation,observed?:RoutedBoard['vias'],
  created?:{regionIds:string[],pourIds:string[]}):Gate<GroundReport>{
  let stage='/pcb/pour/identity'
  try{
    const {area,net,input,plan}=inspect(board,policy),{placed}=board
    const stitches=observed??('ground' in board?board.ground.stitches:[])
    if('ground' in board)assert.deepEqual(stitches,board.ground.stitches)
    const measured=stitches.map(({id,type,blind,...v})=>{
      assert(type===0&&(blind===null||blind===''))
      return {...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)}
    })
    assert.deepEqual(measured,plan.stitches)
    const vias=[...board.vias,...stitches]
    const parts=placed.placement.snapshot.parts,pads=parts.flatMap(p=>p.pads)
    const obrounds=new Set(parts.flatMap(p=>p.pads.filter(q=>q.shape==='OVAL'||q.shape==='ELLIPSE'&&q.w===q.h).map(q=>p.ref+'.'+q.number)))
    const ids=[placed.outline,...placed.attributes,...parts,...pads,...board.lines,...vias,...o.regions,...o.pours,...o.poured.filter(p=>p.id!==p.parent),
      ...o.poured.flatMap(p=>p.fills)].map(p=>p.id)
    assert(ids.every(id=>id.trim())&&new Set(ids).size===ids.length)
    const regions=boundaries(plan.regions,o.regions),pours=boundaries(plan.pours,o.pours)
    if(created){assert.deepEqual(created.regionIds,regions);assert.deepEqual(created.pourIds,pours)}
    verifyPadConnections(board,net,o.heat)
    assert(o.poured.length===faces.length)
    const sdk=verifyPourOutlines(o)
    const surfaces=new Map<Layer,Piece[]>()
    let solids=0,strokes=0
    for(const p of o.pours){
      stage='/pcb/pour/geometry/'+p.layer
      const child=o.poured.find(a=>a.layer===p.layer&&a.parent===p.id)
      assert(child&&child.fills.some(f=>f.fill))
      const copper=child.fills.flatMap(f=>pieces(f,policy.minNeckMil))
      for(const piece of copper){
        checkClearance(area,board,net,p.layer,piece,obrounds,sdk)
        if(piece.solid)solids++;else strokes++
      }
      surfaces.set(p.layer,copper)
    }
    stage='/pcb/pour/returns'
    const returns=verifyStitchCopper(input,board.route,policy,measured,surfaces).map(({via,ground,distanceMil})=>({
      via:board.vias[via].id,ground:typeof ground==='number'?vias[ground].id:ground,distanceMil}))
    const coverage=projections(area,board,net,policy,surfaces,vias,sdk)
    if('failed' in coverage)return reject('PCB_POUR_UNVERIFIED','/pcb/pour/projection/'+coverage.failed,'proposal','信号线对层地铜投影不连续，需调整布局或走线')
    return {ok:true,value:{net,solids,strokes,returns,...coverage},warnings:[]}
  }catch{return reject('PCB_POUR_UNVERIFIED',stage,'proposal','需核实双面地铜、禁铜区、间距、铜颈、孤岛和换层回流')}
}
