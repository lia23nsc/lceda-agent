import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {drawDirectory} from './draw.ts'
import {exact,reject,type Gate} from './fact.ts'
import {cliSession,type LibrarySession} from './library-session.ts'
import {currentReceipt} from './pcb-current-source.ts'
import {checkSingleEnded} from './pcb-differential.ts'
import {exportFabrication,verifyFabrication,type Fabrication} from './pcb-fabrication.ts'
import {placePcb,readPlacedPcb,type PlaceRequest,type PlacedBoard} from './pcb-place-run.ts'
import {pourGround} from './pcb-pour-run.ts'
import type {GroundedBoard,PourPolicy} from './pcb-pour.ts'
import {readRoutedPcb,routePcb,type RoutedBoard} from './pcb-route-run.ts'
import type {RouteRules} from './pcb-route.ts'
import {verifyStackReadings,type StackReading} from './pcb-stack-evidence.ts'
import {stackPlaneTopology} from './pcb-stack-power.ts'
import {checkStackReading,verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import type {PhysicalReading} from './pcb-stack-source.ts'
import {checkPcbStack,pcbScope,transferPcb,type PcbTarget} from './pcb-transfer.ts'
import type {PowerBudget} from './power-tree.ts'
import {projectWindow,receipts} from './project-window.ts'

type BoardOptions=Required<Pick<PlaceRequest,'board'|'ports'>> & Pick<PlaceRequest,'sides'> & {rules?:RouteRules,ground?:PourPolicy}
type CurrentSummary=ReturnType<typeof currentReceipt>['summary']
type BoardResult=PlacedBoard|RoutedBoard|GroundedBoard|(GroundedBoard & {fabrication:Fabrication,current:CurrentSummary,physical:'UNVERIFIED'})
export function boardRequest(raw:unknown):Gate<BoardOptions>{
  const bad=()=>reject('INPUT_INVALID','/pcb/input','user','请核对仓外板框、边距、器件净距、去耦与隔热限制及排针方向')
  const keys='version,board,ports'+(raw&&Object.hasOwn(raw,'sides')?',sides':'')
  if(!(exact(raw,keys)&&raw.version===1||exact(raw,keys+',rules')&&raw.version===2||
    exact(raw,keys+',rules,ground')&&raw.version===3)||!Array.isArray(raw.ports)||
    !exact(raw.board,'minX,minY,maxX,maxY,marginMil,gapMil,maxBypassMm,minThermalMm'))return bad()
  const b=raw.board as BoardOptions['board'],ports=raw.ports
  if(!Object.values(b).every(Number.isFinite)||Math.min(b.maxX-b.minX,b.maxY-b.minY)<=2*b.marginMil||
    Math.min(b.marginMil,b.gapMil,b.maxBypassMm,b.minThermalMm)<=0)return bad()
  if(ports.some(p=>!(exact(p,'ref,edge')||exact(p,'ref,edge,reverse')&&typeof p.reverse==='boolean')||
    typeof p.ref!=='string'||!/^J[1-9]\d*$/.test(p.ref)||typeof p.edge!=='string'||!['top','bottom','left','right'].includes(p.edge))||
    new Set(ports.map(p=>p.ref)).size!==ports.length)return bad()
  const value:BoardOptions={board:b,ports}
  if(Object.hasOwn(raw,'sides')){
    if(raw.sides!=='top'&&raw.sides!=='prefer-top')return reject('INPUT_INVALID','/pcb/sides','user','请选择仅顶层 top 或顶层优先 prefer-top')
    value.sides=raw.sides
  }
  if(raw.version!==1){
    const r=raw.rules as RouteRules
    if(!exact(r,'signalMil,powerMil,groundMil,clearanceMil,edgeMil,viaHoleMil,viaDiameterMil,stepMil')||
      !Object.values(r).every(n=>Number.isFinite(n)&&n>0)||r.viaHoleMil>=r.viaDiameterMil||
      2*r.edgeMil+Math.max(r.signalMil,r.groundMil,r.powerMil,r.viaDiameterMil)>=Math.min(b.maxX-b.minX,b.maxY-b.minY)||
      Math.ceil((b.maxX-b.minX)/r.stepMil)*Math.ceil((b.maxY-b.minY)/r.stepMil)>1_000_000)
      return reject('INPUT_INVALID','/pcb/input','user','请核对双层布线的网类线宽、间距、板边、通孔尺寸和寻路网格（mil）')
    value.rules=r
    if(raw.version===3){
      const g=raw.ground as PourPolicy
      if(!(exact(raw.ground,'minNeckMil,maxReturnMil')||exact(raw.ground,'minNeckMil,maxReturnMil,maxDetourMil')&&
        typeof g.maxDetourMil==='number'&&Number.isFinite(g.maxDetourMil)&&g.maxDetourMil>=0&&g.maxDetourMil<=g.maxReturnMil)||
        ![g.minNeckMil,g.maxReturnMil].every(n=>Number.isFinite(n)&&n>1e-7)||
        g.minNeckMil>Math.min(r.groundMil,(r.viaDiameterMil-r.viaHoleMil)/2))
        return reject('INPUT_INVALID','/pcb/input','user','请核对地铜最小铜颈、回流限距、绕行预算和过孔单边环宽（mil）')
      value.ground=g
    }
  }
  return {ok:true,value:structuredClone(value),warnings:[]}
}

/** Only the independently verified copy may supply trace and via dimensions. */
export function stackBoardRequest(raw:unknown,seed:StackSeed):Gate<BoardOptions>{
  if(!(exact(raw,'version,board,ports,ground')||exact(raw,'version,board,ports,ground,sides'))||raw.version!==4)
    return reject('INPUT_INVALID','/pcb/input','user','叠层副本需第四版机械与回流条件，不接受另设布线参数')
  const checked=verifyStackSeed(seed)
  if(!checked.ok)return checked
  const {rules:{via,finish,...rules}}=checked.value.plan
  try{stackPlaneTopology(checked.value.plan)}
  catch{return reject('STACK_REFERENCE','/pcb/stack','user','需核准层序、相邻参考地及单网整面供电')}
  return boardRequest({...raw,version:3,rules})
}

/** Enter only from the same run's independently reopened schematic. No user-supplied project ID. */
export async function buildPcb(original:PcbTarget,options:BoardOptions,path:string,offline?:LibrarySession,budget?:PowerBudget):Promise<Gate<BoardResult>>{
  let stage='/pcb/input',cleanup=false,dir=''
  try{
    const checked=boardRequest({...options,version:options.ground?3:options.rules?2:1}),out=drawDirectory(path)
    assert(checked.ok&&out.ok)
    // Bind the default only when creating a new board. Historical receipts without sides remain top-only.
    checked.value.sides??='prefer-top'
    const {rules,ground,...mechanical}=checked.value,target=structuredClone(original),{binding,pcbUuid,uniqueIds}=target,{projectId}=binding
    const seed=checkPcbStack(target),readings:StackReading[]=[]
    if(seed&&rules)return reject('INPUT_INVALID','/pcb/stack','operator','多层副本的布局验收不接受双层布线规则')
    const power=ground?structuredClone(budget):undefined
    assert(projectId.trim()&&pcbUuid.trim()&&binding.pcbUuid===pcbUuid&&Object.keys(uniqueIds).length===target.input.design.library.size)
    assert(mechanical.ports.every(p=>target.input.design.library.has(p.ref)))
    if(rules){
      const signals=checkSingleEnded(target.input.design.compiled)
      if(!signals.ok)return signals
    }
    mkdirSync(out.value,{mode:0o700});dir=out.value
    const record=receipts(dir),seen=new Set(seed?[seed.saved.sessionId,seed.reopened.sessionId]:[]),io=offline??cliSession()
    const {compiled,library}=target.input.design
    record('pcb-source',{...target,input:{...target.input,design:{compiled:{...compiled,mapping:[...compiled.mapping]},library:[...library]}},...checked.value})
    async function run(label:string,saved?:BoardResult):Promise<Gate<BoardResult>>{
      stage='/pcb/'+label+'/open'
      let active=''
      return projectWindow<Gate<BoardResult>>(io,seen,pending=>{
        cleanup=pending
        if(!pending)record('closed-'+label,{projectId,sessionId:active})
      },async({sessionId,reopen,watch,read})=>{
        active=sessionId
        const guard=await reopen(projectId)
        const allowed=[pcbUuid,...binding.pages.map(p=>p.pageUuid)]
        watch(()=>`if(!await (async()=>{${guard}})())return false;
          const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
          return !d||(${JSON.stringify(allowed)}.includes(d.uuid)&&(!d.parentProjectUuid||d.parentProjectUuid===${JSON.stringify(projectId)}));`)
        record('open-'+label,{sessionId,projectId,pcbUuid})
        let result:Gate<BoardResult>
        if(saved&&'ground' in saved){
          // Export verifies the reopened board before and after reading the three manufacturing files.
          let current:CurrentSummary|undefined
          const fab=await exportFabrication(target,saved,dir,{read,record,onReopened:board=>{
            const receipt=currentReceipt(board,power)
            record('pcb-current',{pcbUuid,...receipt})
            current=receipt.summary
          }})
          if(!fab.ok)return fab
          assert(current)
          return {ok:true,value:{...saved,fabrication:fab.value,current,physical:'UNVERIFIED'},warnings:fab.warnings}
        }else if(saved&&'route' in saved){
          if(!ground)return readRoutedPcb(target,saved,read)
          result=await pourGround(target,saved,ground,{read,record})
        }else if(saved){
          const placed=await readPlacedPcb(target,saved,read)
          if(!placed.ok)return placed
          if(rules){
            record('pcb-placement-reopened',placed.value)
            result=await routePcb(target,placed.value,rules,{read,record},ground)
          }else result=placed
        }else{
          const transferred=await transferPcb(target,{read,record})
          if(!transferred.ok)return transferred
          result=await placePcb(target,{snapshot:transferred.value,...mechanical},{read,record})
        }
        if(!offline&&result.ok&&(!saved||rules))await new Promise(resolve=>setTimeout(resolve,8000))
        if(seed&&result.ok){
          stage='/pcb/'+label+'/stack'
          const physical=await read(pcbScope(target)+'return physical;') as PhysicalReading
          const reading=checkStackReading(seed,sessionId,physical)
          record('pcb-stack-'+label,reading)
          readings.push(reading)
        }
        return result
      })
    }
    const saved=await run('saved')
    const placed=saved.ok?await run('reopened',saved.value):saved
    const routed=placed.ok&&'route' in placed.value?await run('route-reopened',placed.value):placed
    const result=routed.ok&&'ground' in routed.value?await run('pour-reopened',routed.value):routed
    if(!result.ok){record('pcb-stopped',{issues:result.issues,cleanup});return result}
    if(seed){
      stage='/pcb/stack/verify'
      const verified=verifyStackReadings(seed.input,seed.target,readings[0],readings[1])
      if(!verified.ok){record('pcb-stopped',{issues:verified.issues,cleanup});return verified}
      record('pcb-stack-verified',verified.value)
    }
    if(ground){
      stage='/pcb/fab/disk'
      assert('fabrication' in result.value)
      const {fabrication,current,physical,...board}=result.value
      const disk=await verifyFabrication(target,board,dir,fabrication)
      if(!disk.ok){record('pcb-stopped',{issues:disk.issues,cleanup});return disk}
      record('pcb-files-verified',{fabrication,current,physical})
    }else record('pcb-pass',result.value)
    return result
  }catch{
    if(dir)try{receipts(dir)('pcb-stopped',{stage,cleanup})}catch{}
    return cleanup?reject('CLEANUP_PENDING',stage,'operator','未确认独立窗口安全关闭，请核对会话后再继续'):
      reject('PCB_UNVERIFIED',stage,'operator','无法确认 PCB 输入、工程身份或保存结果，请检查本地回执')
  }
}
