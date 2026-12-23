import assert from 'node:assert/strict'
import {lineLineDistance,mm2mil,padDistance,padLineDistance,pointSegmentDistance,type GeomLine} from '../../kernel/checker/geometry.ts'
import {reject,type Gate} from './fact.ts'
import {requiresPairRouting} from './pcb-differential.ts'
import {routeCoordinate,type Trace,type Via} from './pcb-route-check.ts'
import {planStack,type StackPlan} from './pcb-stack.ts'
import type {PcbPad} from './pcb-transfer.ts'

type LayerMap={copperOrder:number[],signalLayers:{position:number,layerId:number,referenceId:number}[],
  ground:string,topId:number,bottomId:number,referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED'}
export type StackGeometry={
  lines:(Omit<Trace,'layer'>&{layer:number})[],pads:PcbPad[],maxReturnMil:number,differentialPairs:unknown[],supplyNets?:string[],
  vias:(Via & {copperSpan:number[]|null,type?:number,blind?:string})[]
}
type Point={x:number,y:number}
type Origin={source:'via'|'pad',index:number}
type Drill=Origin & Point & {hole:number,net:string,radius:number}
export type GeometryReport=LayerMap & {
  antiPads:(Origin & Point & {layerId:number,radiusMil:number})[],
  returns:(Origin & {referenceIds:number[],nearest:Origin,distanceMil:number})[]
}

/** The host binds the saved and reopened PCB to the verified stack. Recheck the
 * physical map against its order row here before computing any routing limits. */
export function stackRouting(plan:StackPlan):Gate<LayerMap>{
  try{
    const {copper,verification,order,rules}=plan
    assert(verification==='electrical')
    const ground=copper.find(l=>l.role==='ground')?.net
    assert(ground)
    const factory=planStack({profile:order.profile,rules,ground,roles:copper.map(c=>c.role==='signal'?
      {kind:'signal',reference:copper.find(l=>l.layerId===c.referenceId)!.position}:
      c.role==='power'?{kind:'power',net:c.net!}:{kind:'ground'})})
    assert(factory.ok);assert.deepEqual(plan,{...factory.value,verification})
    const copperOrder=copper.map(c=>c.layerId),signalLayers=copper.flatMap(({position,layerId,referenceId})=>
      referenceId===null?[]:[{position,layerId,referenceId}])
    return {ok:true,value:{copperOrder,signalLayers,topId:copperOrder[0],bottomId:copperOrder.at(-1)!,ground,
      referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED'},warnings:factory.warnings}
  }catch{return reject('STACK_ROUTING','/stack','operator','需与核定板厂规格一致的完整物理叠层和相邻地参考')}
}

const eps=1e-9
const distance=(p:Point,q:Point)=>Math.hypot(p.x-q.x,p.y-q.y)
const netName=(v:string)=>typeof v==='string'&&v.trim()===v&&v.length>0
const endpoint=(p:Point,l:GeomLine)=>routeCoordinate(p.x)===routeCoordinate(l.x1)&&routeCoordinate(p.y)===routeCoordinate(l.y1)||
  routeCoordinate(p.x)===routeCoordinate(l.x2)&&routeCoordinate(p.y)===routeCoordinate(l.y2)
const toLine=(p:Point,l:GeomLine)=>pointSegmentDistance(p.x,p.y,l.x1,l.y1,l.x2,l.y2)-l.width/2

/** Geometry in absolute SDK mil, including bottom-side pads. Through barrels
 * cross every copper layer even when their traces use just two inner faces.
 * Reported anti-pad radii enclose the keepouts. Actual fill needs separate proof. */
export function verifyStackRouting(plan:StackPlan,geometry:StackGeometry):Gate<GeometryReport>{
  const map=stackRouting(plan)
  if(!map.ok)return map
  const {signalLayers,ground,topId,bottomId,copperOrder}=map.value,{limits,rules:r}=plan
  const planes=plan.copper.filter(l=>l.role!=='signal'),power=new Set(planes.filter(p=>p.role==='power').map(p=>p.net))
  const references=new Map(signalLayers.map(l=>[l.layerId,l.referenceId]))
  const antiPads:GeometryReport['antiPads']=[],returns:GeometryReport['returns']=[],drills:Drill[]=[]
  let path='/routing'
  try{
    const {lines,pads,vias,maxReturnMil,differentialPairs,supplyNets=[]}=geometry
    if(!Array.isArray(differentialPairs))return reject('DIFFERENTIAL_UNVERIFIED','/pairs','operator','缺少差分对登记回读')
    assert(Array.isArray(lines)&&lines.length&&Array.isArray(pads)&&Array.isArray(vias)&&Number.isFinite(maxReturnMil)&&maxReturnMil>0)
    if(differentialPairs.length||requiresPairRouting([...lines,...pads,...vias].map(p=>p.net)))
      return reject('DIFFERENTIAL_REQUIRED','/pairs','research','差分信号需另行校验配对、阻抗及偏斜')
    path='/supplyNets'
    assert(Array.isArray(supplyNets)&&new Set(supplyNets).size===supplyNets.length&&
      supplyNets.every(n=>netName(n)&&n!==ground&&lines.some(l=>l.net===n)))
    // A routed supply has no plane exemption. It still needs continuity and return vias.
    const clearance=r.clearanceMil,supplies=new Set([...power,...supplyNets])
    for(const [index,v] of vias.entries()){
      path=`/vias/${index}`
      assert(netName(v.net)&&[v.x,v.y].every(Number.isFinite)&&v.hole===r.viaHoleMil&&v.diameter===r.viaDiameterMil)
      assert((v.diameter-v.hole)/2+eps>=mm2mil(limits.viaRingMm))
      // A planned span cannot override contradictory SDK fields on a readback.
      if('id' in v||'type' in v||'blind' in v)assert(v.type===0&&v.blind==='')
      assert.deepEqual(v.copperSpan,copperOrder)
      drills.push({source:'via',index,net:v.net,x:v.x,y:v.y,hole:v.hole,radius:v.diameter/2})
    }
    const lands=pads.map((p,index)=>{
      path=`/pads/${index}`
      assert((p.net===''||netName(p.net))&&[p.x,p.y,p.w,p.h,p.rotation].every(Number.isFinite)&&p.rotation%90===0&&
        Math.min(p.w,p.h)>0&&['ELLIPSE','OVAL','RECT'].includes(p.shape))
      if(p.layer===12){
        assert(p.plated===true&&p.hole!==null&&Number.isFinite(p.hole)&&p.hole>0&&
          (Math.min(p.w,p.h)-p.hole)/2+eps>=mm2mil(limits.pthRingMm))
        const radius=(p.shape==='RECT'?Math.hypot(p.w,p.h):Math.max(p.w,p.h))/2
        drills.push({source:'pad',index,net:p.net,x:p.x,y:p.y,hole:p.hole,radius})
      }else assert((p.layer===topId||p.layer===bottomId)&&p.hole===null&&p.plated===false)
      const [w,h]=p.rotation%180?[p.h,p.w]:[p.w,p.h]
      return {x:p.x,y:p.y,w,h,num:p.number,netName:p.net,layerId:p.layer,shape:'RECT' as const}
    })
    const wall=(d:Drill,outer=false)=>d.hole/2+mm2mil(d.source==='via'?
      limits.viaToCopperMm:outer?limits.outerPthToTraceMm:limits.innerPthToCopperMm)
    const keepout=(d:Drill)=>Math.max(d.radius+clearance,wall(d))
    const centre=(d:Drill)=>({x1:d.x,y1:d.y,x2:d.x,y2:d.y,width:0,layerId:12,netName:d.net})
    // A square header land has flat sides. Use its rotated box, independently of the round drill.
    const box=(d:Drill)=>d.source==='pad'&&pads[d.index].shape==='RECT'?lands[d.index]:undefined
    const toCopper=(a:Drill,b:Drill)=>box(b)?padLineDistance(box(b)!,centre(a)):distance(a,b)-b.radius
    for(const [i,d] of drills.entries()){
      const {source,index,x,y}=d
      path=`/${source}s/${index}`
      for(const p of planes)if(p.net!==d.net)antiPads.push({source,index,x,y,layerId:p.layerId,radiusMil:keepout(d)})
      for(const q of drills.slice(0,i)){
        const pitch=distance(d,q),gap=d.source==='pad'&&q.source==='pad'?limits.padToPadHoleMm:limits.viaToViaHoleMm
        assert(pitch+eps>=(d.hole+q.hole)/2+mm2mil(gap))
        if(!d.net||d.net!==q.net){
          const a=box(d),b=box(q)
          const edge=a&&b?padDistance(a,b):a?toCopper(q,d)-q.radius:toCopper(d,q)-d.radius
          assert(edge+eps>=clearance&&toCopper(d,q)+eps>=wall(d)&&toCopper(q,d)+eps>=wall(q))
        }
      }
      if(source==='via')for(const pad of lands)assert(padLineDistance(pad,centre(d))+eps>=keepout(d))
    }
    const tracks:GeomLine[]=[],groups=new Map<GeomLine,Set<GeomLine>>()
    const exits=new Map<Drill,Set<GeomLine>>()
    const clear=(d:Drill,trace:GeomLine,outer=false)=>{
      const gap=toLine(d,trace),land=box(d)
      return (land?padLineDistance(land,trace):gap-d.radius)+eps>=clearance&&gap+eps>=wall(d,outer)
    }
    function join(a:GeomLine,b:GeomLine){
      const target=groups.get(a)!,source=groups.get(b)!
      if(target!==source)for(const l of source){target.add(l);groups.set(l,target)}
    }
    for(const [index,l] of lines.entries()){
      path=`/lines/${index}`
      assert(references.has(l.layer)&&netName(l.net)&&[l.x1,l.y1,l.x2,l.y2,l.width].every(Number.isFinite)&&
        (l.x1!==l.x2||l.y1!==l.y2)&&l.width>=(l.net===ground?r.groundMil:supplies.has(l.net)?r.powerMil:r.signalMil))
      const trace={...l,netName:l.net,layerId:l.layer},outer=l.layer===topId||l.layer===bottomId
      groups.set(trace,new Set([trace]))
      for(const q of tracks)if(q.layerId===l.layer){
        const gap=lineLineDistance(trace,q)
        if(q.netName!==l.net)assert(gap+eps>=clearance)
        else if(gap===0)join(trace,q)
      }
      for(const pad of lands)if(pad.netName!==l.net&&(pad.layerId===12||pad.layerId===l.layer))
        assert(padLineDistance(pad,trace)+eps>=clearance)
      for(const d of drills){
        if(l.net!==d.net)assert(clear(d,trace,outer))
        if(l.net===ground||power.has(l.net)||d.net===ground||clear(d,trace))continue
        assert(l.net===d.net)
        if(!exits.has(d))exits.set(d,new Set())
        exits.get(d)!.add(trace)
      }
      tracks.push(trace)
    }
    // A pad escape can turn inside the anti-pad. Follow only same-face joints inside
    // that keepout, so a later pass returning from elsewhere cannot share the exemption.
    for(const [d,near] of exits){
      const reached=new Set([...near].filter(l=>endpoint(d,l)))
      for(const l of reached)for(const [x,y] of [[l.x1,l.y1],[l.x2,l.y2]]){
        if(clear(d,{...l,x1:x,y1:y,x2:x,y2:y}))continue
        for(const q of near)if(q.layerId===l.layerId&&endpoint({x,y},q))reached.add(q)
      }
      const missed=[...near].find(l=>!reached.has(l))
      if(missed){path=`/lines/${tracks.indexOf(missed)}`;assert.fail()}
    }
    const grounds=drills.filter(d=>d.net===ground)
    for(const d of drills){
      const {net,source,index}=d
      if(!net||net===ground||power.has(net))continue
      path=`/${source}s/${index}`
      const contacts=tracks.filter(l=>l.netName===net&&endpoint(d,l)),layers=new Set(contacts.map(l=>l.layerId))
      if(source==='via')assert(layers.size>=2)
      if(layers.size<2)continue
      for(const l of contacts)join(contacts[0],l)
      const referenceIds=[...new Set(signalLayers.filter(l=>layers.has(l.layerId)).map(l=>l.referenceId))]
      if(referenceIds.length<2)continue
      const [nearest]=grounds.slice().sort((a,b)=>distance(a,d)-distance(b,d))
      if(!nearest||distance(d,nearest)>maxReturnMil)
        return reject('STACK_RETURN',path,'proposal','换参考地处需在限距内布置贯穿同一地网的回流孔')
      returns.push({source,index,referenceIds,nearest:{source:nearest.source,index:nearest.index},distanceMil:distance(d,nearest)})
    }
    path='/routing/transitions'
    const signalNets=new Set<string>()
    for(const group of new Set(groups.values())){
      const [{netName:net}]=group
      if(net!==ground&&!power.has(net))assert(!signalNets.has(net))
      signalNets.add(net)
    }
    return {ok:true,value:{...map.value,antiPads,returns},warnings:map.warnings}
  }catch{return reject('STACK_GEOMETRY',path,'proposal','核对物理信号层、贯通孔跨度、孔环、钻孔间距和异网反焊盘净空',[plan.sources[2].sha256])}
}
