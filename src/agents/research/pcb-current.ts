import assert from 'node:assert/strict'
import {parseDatum,reject,type Datum,type EvidenceIndex,type Gate} from './fact.ts'
import {inspectRoute,type RoutedBoard} from './pcb-route-run.ts'
import type {PowerBudget} from './power-tree.ts'

const copper=['minCopperUm','widthLossPct','maxResistivityNanoOhmM','maxRiseC','minOperatingMv','maxDropMv'] as const
const barrel=['maxBoardMm','minBarrelUm','holeLossMm','minBarrelMa'] as const
type Key=typeof copper[number]|typeof barrel[number]
/** Host-reviewed bounds for this PCB and operating mode. Use resistivity at worst copper temperature,
 * the strictest operating voltage floor and the drop allowance allocated to traces and barrels alone.
 * Hole loss is the maximum design-to-finished diameter reduction across vias AND PTHs. Both must
 * have independent continuous-current qualification covering the specified stack and thermal limits. */
export type CurrentLimits={pcbUuid:string,index:EvidenceIndex} & Partial<Record<Key,Datum<number>>>
export type CurrentReport={rail:string,loadMa:number,limitMa:number,traceMa:number,riseC:number,traceOhm:number,
  vias:number,pth:number,barrelOhm:number,dropMv:number,lossMw:number,evidenceIds:string[]}
const positive=(n:number)=>Number.isFinite(n)&&n>0

function checkBudget(b:RoutedBoard,budget:PowerBudget){
  const {rails,loads,branches,caps,regulators}=budget,{snapshot,capacitors}=b.placed.placement
  assert(rails.length===1&&!regulators.length&&loads.length)
  const s=rails[0],{rail,loadMa,limitMa}=s
  assert([s.minMv,s.maxMv,loadMa,limitMa].every(positive)&&s.minMv<=s.maxMv&&limitMa>=loadMa&&s.remainingMa===limitMa-loadMa)
  assert(capacitors.every(c=>c.supply===rail&&c.ground==='GND'&&caps.includes(c.powerPins[1].split('.')[0])&&
    loads.some(l=>l.ref===c.powerPins[0].split('.')[0])))
  const parts=new Map(snapshot.parts.map(p=>[p.ref,p.pads]))
  const connected=(ref:string)=>[rail,'GND'].every(net=>parts.get(ref)?.some(p=>p.net===net))
  assert(connected(s.ref)&&caps.every(connected)&&loads.every(l=>connected(l.ref)&&positive(l.loadMa)&&
    positive(l.lowerHeadroomMv)&&l.lowerHeadroomMv<s.minMv&&Number.isFinite(l.upperHeadroomMv)&&l.upperHeadroomMv>=0))
  const charges=[...branches,...loads],refs=[s.ref,...caps,...charges.map(c=>c.ref)]
  assert(new Set(refs).size===refs.length&&charges.every(c=>{
    const [ref,pin,...extra]=c.ref.split('.')
    return c.rail===rail&&Number.isFinite(c.loadMa)&&c.loadMa>=0&&!extra.length&&parts.get(ref)?.some(p=>pin===undefined||p.number===pin)
  }))
  const billed=new Set(refs.map(ref=>ref.split('.')[0]))
  assert(snapshot.parts.every(p=>billed.has(p.ref)||!p.pads.some(a=>a.net===rail)))
  assert(charges.reduce((ma,c)=>ma+c.loadMa,0)===loadMa)
  const ids=new Set(s.evidenceIds)
  assert([s,...charges].every(c=>Array.isArray(c.evidenceIds)&&c.evidenceIds.length&&
    c.evidenceIds.every(id=>typeof id==='string'&&id.trim()&&(!c.loadMa||ids.has(id)))))
  return s
}

/** Shared checks for the process-independent bill of copper and the qualified DC estimate. */
export function currentLoop(board:RoutedBoard,budget:PowerBudget){
  const {placed,rules,route,lines,vias}=board,{snapshot}=placed.placement,source=placed.request.snapshot
  assert(board.drc===true&&board.ratlines===0&&snapshot.unit==='mil')
  for(const key of ['pcbUuid','projectId','schematicUuid'] as const)
    assert(snapshot[key].trim()&&source[key]===snapshot[key])
  inspectRoute(placed,rules,route,{lines,vias},lines.map(l=>l.id),vias.map(v=>v.id))
  const s=checkBudget(board,budget),loop=(p:{net:string})=>p.net===s.rail||p.net==='GND'
  const traces=lines.filter(loop),holes=vias.filter(loop)
  const pth=snapshot.parts.flatMap(p=>p.pads.filter(a=>loop(a)&&a.plated).map(a=>a.hole!))
  return {s,pcbUuid:snapshot.pcbUuid,traces,holes,pth}
}

/** Screen the original routed two-layer, single-source DC loop against its matching checkPowerTree
 * budget. Charge every branch, via and plated pad in series at the source rating. Take no credit for
 * ground pours or parallel paths. The host must bind the reviewed budget and limits to the same job. */
export function checkPcbCurrent(board:RoutedBoard,budget:PowerBudget,limits?:CurrentLimits):Gate<CurrentReport>{
  const path='/pcb/current'
  try{
    const {s,pcbUuid,traces,holes,pth}=currentLoop(board,budget),{rail,limitMa,loadMa}=s
    const diameters=[...holes.map(v=>v.hole),...pth]
    if(!limits||limits.pcbUuid!==pcbUuid||!limits.index)
      return reject('SOURCE_UNVERIFIED',path+'/limits','research','需本板成品铜厚、线宽公差、铜温电阻率、允许温升及压降，有孔时还需板厚、成孔、孔铜下限和持续载流依据')
    const v={} as Record<Key,number>,ids=new Set(s.evidenceIds)
    for(const k of [...copper,...(diameters.length?barrel:[])]){
      const allowZero=k==='widthLossPct'||k==='holeLossMm'
      const d=parseDatum(limits[k],(n):n is number=>typeof n==='number'&&(n>0||allowZero&&n===0),limits.index,path+'/'+k)
      if(!d.ok||d.value.fact.source!=='rule'||d.value.evidenceIds.some(id=>limits.index.get(id)==='library'))
        return reject('SOURCE_UNVERIFIED',path+'/'+k,'research','需要已核准工艺、实测或工程推导的边界值')
      d.value.evidenceIds.forEach(id=>ids.add(id));v[k]=d.value.fact.value
    }
    assert(v.widthLossPct<100&&diameters.every(d=>d*.0254>v.holeLossMm))
    const evidenceIds=[...ids].sort(),fail=(key:string,message:string)=>reject('ELECTRICAL',path+'/'+key,'proposal',message,evidenceIds)
    if(diameters.length&&v.minBarrelMa<limitMa)return fail('minBarrelMa','过孔或通孔的持续载流下限不足')
    // Brooks & Adam fit to IPC-2152, external traces only. See KiCad/kicad-source-mirror
    // df8ee8981210e57e6bb01f836043e5111213aeb0, pcb_calculator/tracks_width_versus_current_formula.md
    // and pcb_calculator/calculator_panels/panel_via_size.cpp (barrel section and DC resistance).
    const shrink=1-v.widthLossPct/100,widthMil=traces.reduce((w,t)=>Math.min(w,t.width*shrink),Infinity)
    const factor=215.3*widthMil**(-1.15)/(v.minCopperUm/25.4)
    const riseC=factor*(limitMa/1000)**2,traceMa=1000*Math.sqrt(v.maxRiseC/factor)
    if(riseC>v.maxRiseC)return fail('maxRiseC',`外层导线估算温升 ${riseC} °C 超限`)
    // Length and width in mm, thickness in µm, resistivity in nΩ·m.
    const rho=v.maxResistivityNanoOhmM/1000
    const traceOhm=traces.reduce((r,t)=>r+rho*Math.hypot(t.x2-t.x1,t.y2-t.y1)/(t.width*shrink*v.minCopperUm),0)
    const barrelOhm=diameters.reduce((r,d)=>r+rho*v.maxBoardMm/(Math.PI*(d*.0254-v.holeLossMm+v.minBarrelUm/1000)*v.minBarrelUm),0)
    const dropMv=(traceOhm+barrelOhm)*limitMa,lossMw=dropMv*limitMa/1000
    assert([traceOhm,traceMa,riseC,dropMv,lossMw].every(positive)&&(!diameters.length||positive(barrelOhm)))
    if(dropMv>v.maxDropMv||s.minMv-dropMv<=v.minOperatingMv||budget.loads.some(l=>l.lowerHeadroomMv<dropMv))
      return fail('maxDropMv',`回路估算压降 ${dropMv} mV 超出分配预算或负载工作电压余量`)
    return {ok:true,value:{rail,limitMa,loadMa,traceMa,riseC,traceOhm,barrelOhm,vias:holes.length,pth:pth.length,dropMv,lossMw,evidenceIds},
      warnings:[{level:'warn',code:'PCB_DC_ESTIMATE',path,remedy:'operator',evidenceIds,
        message:'仅估算双层单电源稳态走线和孔壁，须另核对焊盘、接触电阻、热耦合、上电瞬态与故障保护。'}]}
  }catch{return reject('PCB_CURRENT_UNVERIFIED',path,'research','需核对双层布线回执、单路供电预算、负载和工艺边界')}
}
