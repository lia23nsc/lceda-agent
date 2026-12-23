import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {drawDirectory} from './draw.ts'
import {exact,reject,type Gate} from './fact.ts'
import {cliSession,type LibrarySession} from './library-session.ts'
import {placePcb,readPlacedPcb,type PlaceRequest,type PlacedBoard} from './pcb-place-run.ts'
import {readRoutedPcb,routePcb,type RoutedBoard} from './pcb-route-run.ts'
import type {RouteRules} from './pcb-route.ts'
import {transferPcb,type PcbTarget} from './pcb-transfer.ts'
import {projectWindow,receipts} from './project-window.ts'

type BoardOptions=Required<Omit<PlaceRequest,'snapshot'>> & {rules?:RouteRules}
type BoardResult=PlacedBoard|RoutedBoard
export function boardRequest(raw:unknown):Gate<BoardOptions>{
  const bad=()=>reject('INPUT_INVALID','/pcb/input','user','请核对仓外板框、边距、器件净距、去耦与隔热限制及排针方向')
  if(!(exact(raw,'version,board,ports')&&raw.version===1||exact(raw,'version,board,ports,rules')&&raw.version===2)||!Array.isArray(raw.ports)||
    !exact(raw.board,'minX,minY,maxX,maxY,marginMil,gapMil,maxBypassMm,minThermalMm'))return bad()
  const b=raw.board as BoardOptions['board'],ports=raw.ports
  if(!Object.values(b).every(Number.isFinite)||Math.min(b.maxX-b.minX,b.maxY-b.minY)<=2*b.marginMil||
    Math.min(b.marginMil,b.gapMil,b.maxBypassMm,b.minThermalMm)<=0)return bad()
  if(ports.some(p=>!(exact(p,'ref,edge')||exact(p,'ref,edge,reverse')&&typeof p.reverse==='boolean')||
    typeof p.ref!=='string'||!/^J[1-9]\d*$/.test(p.ref)||typeof p.edge!=='string'||!['top','bottom','left','right'].includes(p.edge))||
    new Set(ports.map(p=>p.ref)).size!==ports.length)return bad()
  const value:BoardOptions={board:b,ports}
  if(raw.version===2){
    const r=raw.rules as RouteRules
    if(!exact(r,'signalMil,powerMil,groundMil,clearanceMil,edgeMil,viaHoleMil,viaDiameterMil,stepMil')||
      !Object.values(r).every(n=>Number.isFinite(n)&&n>0)||r.viaHoleMil>=r.viaDiameterMil||
      2*r.edgeMil+Math.max(r.signalMil,r.groundMil,r.powerMil,r.viaDiameterMil)>=Math.min(b.maxX-b.minX,b.maxY-b.minY)||
      Math.ceil((b.maxX-b.minX)/r.stepMil)*Math.ceil((b.maxY-b.minY)/r.stepMil)>1_000_000)
      return reject('INPUT_INVALID','/pcb/input','user','请核对双层布线的网类线宽、间距、板边、通孔尺寸和寻路网格（mil）')
    value.rules=r
  }
  return {ok:true,value:structuredClone(value),warnings:[]}
}

/** Enter only from the same run's independently reopened schematic. No user-supplied project ID. */
export async function buildPcb(original:PcbTarget,options:BoardOptions,path:string,offline?:LibrarySession):Promise<Gate<BoardResult>>{
  let stage='/pcb/input',cleanup=false,dir=''
  try{
    const checked=boardRequest({...options,version:options.rules?2:1}),out=drawDirectory(path)
    assert(checked.ok&&out.ok)
    const {rules,...mechanical}=checked.value,target=structuredClone(original),{binding,pcbUuid,uniqueIds}=target,{projectId}=binding
    assert(projectId.trim()&&pcbUuid.trim()&&binding.pcbUuid===pcbUuid&&Object.keys(uniqueIds).length===target.input.design.library.size)
    assert(mechanical.ports.every(p=>target.input.design.library.has(p.ref)))
    mkdirSync(out.value,{mode:0o700});dir=out.value
    const record=receipts(dir),seen=new Set<string>(),io=offline??cliSession()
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
        if(saved&&'route' in saved)return readRoutedPcb(target,saved,read)
        let result:Gate<BoardResult>
        if(saved){
          const placed=await readPlacedPcb(target,saved,read)
          if(!placed.ok||!rules)return placed
          record('pcb-placement-reopened',placed.value)
          result=await routePcb(target,placed.value,rules,{read,record})
        }else{
          const transferred=await transferPcb(target,{read,record})
          if(!transferred.ok)return transferred
          result=await placePcb(target,{snapshot:transferred.value,...mechanical},{read,record})
        }
        if(!offline&&result.ok)await new Promise(resolve=>setTimeout(resolve,8000))
        return result
      })
    }
    const saved=await run('saved')
    const placed=saved.ok?await run('reopened',saved.value):saved
    const result=placed.ok&&'route' in placed.value?await run('route-reopened',placed.value):placed
    if(!result.ok){record('pcb-stopped',{issues:result.issues,cleanup});return result}
    record('pcb-pass',result.value)
    return result
  }catch{
    if(dir)try{receipts(dir)('pcb-stopped',{stage,cleanup})}catch{}
    return cleanup?reject('CLEANUP_PENDING',stage,'operator','未确认独立窗口安全关闭，请核对会话后再继续'):
      reject('PCB_UNVERIFIED',stage,'operator','无法确认 PCB 输入、工程身份或保存结果，请检查本地回执')
  }
}
