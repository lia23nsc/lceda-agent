import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {exact,reject,type EvidenceKind,type Gate} from './fact.ts'
import {checkPcbCurrent,currentLoop,type CurrentLimits,type CurrentReport} from './pcb-current.ts'
import type {RoutedBoard} from './pcb-route-run.ts'
import type {PowerBudget} from './power-tree.ts'
import {digestPlan} from './run.ts'

type Job={pcbUuid:string,jobSha256:string}
export type CurrentBasis=Job & {rail:string,minMv:number,maxMv:number,loadMa:number,limitMa:number,remainingMa:number,
  loadHeadroomMv:number,traceMm:number,traceSquares:number,minWidthMil:number,vias:number,pth:number,
  minViaDrillMm:number|null,minPthDrillMm:number|null}
/** Host pins the approved manifest digest independently of the evidence bundle and any model output. */
export type CurrentReview={approvedSha256:string,document:Buffer,sources:ReadonlyMap<string,Buffer>}
type Estimate=Gate<CurrentReport & Job & {reviewSha256:string}>

/** Nominal series geometry and supply budget only. Load headroom excludes interface constraints. */
export function currentBasis(board:RoutedBoard,budget:PowerBudget):Gate<CurrentBasis>{
  try{
    const {s,pcbUuid,traces,holes,pth}=currentLoop(board,budget)
    const {rail,minMv,maxMv,loadMa,limitMa,remainingMa}=s
    const jobSha256=digestPlan({board,budget})
    const loadHeadroomMv=Math.min(...budget.loads.map(l=>l.lowerHeadroomMv))
    const drill=(mil:number[])=>mil.length?Math.min(...mil)*.0254:null
    let traceMm=0,traceSquares=0,minWidthMil=Infinity
    for(const t of traces){
      const mil=Math.hypot(t.x2-t.x1,t.y2-t.y1)
      traceMm+=mil*.0254;traceSquares+=mil/t.width;minWidthMil=Math.min(minWidthMil,t.width)
    }
    assert([traceMm,traceSquares,minWidthMil].every(x=>Number.isFinite(x)&&x>0))
    return {ok:true,value:{pcbUuid,jobSha256,rail,minMv,maxMv,loadMa,limitMa,remainingMa,loadHeadroomMv,
      traceMm,traceSquares,minWidthMil,vias:holes.length,pth:pth.length,minViaDrillMm:drill(holes.map(v=>v.hole)),
      minPthDrillMm:drill(pth)},warnings:[]}
  }catch{return reject('PCB_CURRENT_UNVERIFIED','/pcb/current/basis','research','需本工程布线回读及匹配的单路供电预算')}
}

const copper={minCopperUm:'minimum',widthLossPct:'maximum',maxResistivityNanoOhmM:'hot-maximum',
  maxRiseC:'allocated',minOperatingMv:'operating-floor',maxDropMv:'allocated'}
const barrel={maxBoardMm:'maximum',minBarrelUm:'minimum',holeLossMm:'maximum',minBarrelMa:'continuous-minimum'}
const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex')
const text=(v:unknown):v is string=>typeof v==='string'&&!!v.trim()

/** Only the summary is for display. Keep the original budget and board-bound evidence in the local receipt. */
export function currentReceipt(board:RoutedBoard,budget?:PowerBudget,review?:CurrentReview){
  const basis=budget?currentBasis(board,budget):reject('PCB_CURRENT_UNVERIFIED','/pcb/current/budget','research','缺本次系统供电预算')
  const estimate=basis.ok?estimateCurrent(board,budget!,basis.value,review):basis
  const issues=(estimate.ok?estimate.warnings:estimate.issues).map(({code,path,message})=>({code,path,message}))
  const status=estimate.ok?'DC_ESTIMATE':issues.some(i=>i.code==='ELECTRICAL')?'FAILED':'UNVERIFIED'
  return {budget:budget??null,basis:basis.ok?basis.value:null,estimate,summary:{status,issues}}
}

export function verifyPcbCurrent(board:RoutedBoard,budget:PowerBudget,review?:CurrentReview):Estimate{
  return currentReceipt(board,budget,review).estimate
}

/** V1 compact JSON. The reviewer checks each cited location, process, both hole classes present,
 * hot resistivity and interface conditions. Digests establish identity, not the truth of a claim. */
function estimateCurrent(board:RoutedBoard,budget:PowerBudget,basis:CurrentBasis,review?:CurrentReview):Estimate{
  const {pcbUuid,jobSha256,vias,pth,minMv,loadHeadroomMv}=basis
  let path='/pcb/current/review'
  if(!review)return reject('SOURCE_UNVERIFIED',path,'research','缺本板工艺、铜厚下限、热态电阻率、温升及压降分配依据'+
    (vias+pth?'，还需成孔公差、板厚、孔铜下限和逐孔持续载流依据':''))
  try{
    const {document,approvedSha256:reviewSha256,sources}=review
    assert(Buffer.isBuffer(document)&&hash(document)===reviewSha256)
    const doc:unknown=JSON.parse(document.toString('utf8'))
    assert(exact(doc,'version,pcbUuid,jobSha256,process,barrels,limits')&&doc.version===1&&
      document.equals(Buffer.from(JSON.stringify(doc)))&&doc.pcbUuid===pcbUuid&&doc.jobSha256===jobSha256&&text(doc.process))
    assert(doc.barrels===(vias&&pth?'via+pth':vias?'via':pth?'pth':'none'))
    const bounds={...copper,...(vias+pth?barrel:{})},index=new Map<string,EvidenceKind>()
    const limits:CurrentLimits={pcbUuid,index},checked=new Set<string>()
    assert(exact(doc.limits,Object.keys(bounds).join(',')))
    for(const k of Object.keys(bounds) as (keyof typeof bounds)[]){
      path='/pcb/current/review/'+k
      const row=doc.limits[k]
      assert(exact(row,'value,kind,sha256,locator')&&row.kind===bounds[k]&&text(row.locator))
      const {value,sha256,kind}=row
      assert(typeof value==='number'&&Number.isFinite(value)&&text(sha256))
      if(!checked.has(sha256)){
        const source=sources.get(sha256)
        assert(Buffer.isBuffer(source)&&source.length&&hash(source)===sha256)
        checked.add(sha256)
      }
      const id=sha256+'/current/'+k
      index.set(id,kind==='allocated'||kind==='hot-maximum'||kind==='operating-floor'?'derived':'manufacturer')
      limits[k]={fact:{source:'rule',value},evidenceIds:[id]}
    }
    const floor=limits.minOperatingMv!.fact.value!,allocation=limits.maxDropMv!.fact.value!
    path='/pcb/current/review/maxDropMv'
    assert(floor>=minMv-loadHeadroomMv&&allocation<minMv-floor)
    const checkedLoop=checkPcbCurrent(board,budget,limits)
    if(!checkedLoop.ok)return checkedLoop
    return {...checkedLoop,value:{...checkedLoop.value,pcbUuid,jobSha256,reviewSha256}}
  }catch{return reject('SOURCE_UNVERIFIED',path,'research','核对独立审批摘要、工程、稳态预算、工艺范围和原始依据')}
}
