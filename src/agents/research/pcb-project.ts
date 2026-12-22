import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {drawDirectory} from './draw.ts'
import {exact,reject,type Gate} from './fact.ts'
import {cliSession,type LibrarySession} from './library-session.ts'
import {placePcb,readPlacedPcb,type PlaceRequest,type PlacedBoard} from './pcb-place-run.ts'
import {transferPcb,type PcbTarget} from './pcb-transfer.ts'
import {projectWindow,receipts} from './project-window.ts'

type Mechanical=Required<Omit<PlaceRequest,'snapshot'>>
export function boardRequest(raw:unknown):Gate<Mechanical>{
  const bad=()=>reject('INPUT_INVALID','/pcb/input','user','请核对仓外板框、边距、器件净距、去耦与隔热限制及排针方向')
  if(!exact(raw,'version,board,ports')||raw.version!==1||!Array.isArray(raw.ports)||
    !exact(raw.board,'minX,minY,maxX,maxY,marginMil,gapMil,maxBypassMm,minThermalMm'))return bad()
  const b=raw.board as Mechanical['board'],ports=raw.ports
  if(!Object.values(b).every(Number.isFinite)||Math.min(b.maxX-b.minX,b.maxY-b.minY)<=2*b.marginMil||
    Math.min(b.marginMil,b.gapMil,b.maxBypassMm,b.minThermalMm)<=0)return bad()
  if(ports.some(p=>!(exact(p,'ref,edge')||exact(p,'ref,edge,reverse')&&typeof p.reverse==='boolean')||
    typeof p.ref!=='string'||!/^J[1-9]\d*$/.test(p.ref)||typeof p.edge!=='string'||!['top','bottom','left','right'].includes(p.edge))||
    new Set(ports.map(p=>p.ref)).size!==ports.length)return bad()
  return {ok:true,value:structuredClone({board:b,ports}),warnings:[]}
}

/** Enter only from the same run's independently reopened schematic. No user-supplied project ID. */
export async function buildPcb(original:PcbTarget,options:Mechanical,path:string,offline?:LibrarySession):Promise<Gate<PlacedBoard>>{
  let stage='/pcb/input',cleanup=false,dir=''
  try{
    const checked=boardRequest({...options,version:1}),out=drawDirectory(path)
    assert(checked.ok&&out.ok)
    const mechanical=checked.value,target=structuredClone(original),{binding,pcbUuid,uniqueIds}=target,{projectId}=binding
    assert(projectId.trim()&&pcbUuid.trim()&&binding.pcbUuid===pcbUuid&&Object.keys(uniqueIds).length===target.input.design.library.size)
    assert(mechanical.ports.every(p=>target.input.design.library.has(p.ref)))
    mkdirSync(out.value,{mode:0o700});dir=out.value
    const record=receipts(dir),seen=new Set<string>(),io=offline??cliSession()
    const {compiled,library}=target.input.design
    record('pcb-source',{...target,input:{...target.input,design:{compiled:{...compiled,mapping:[...compiled.mapping]},library:[...library]}},...mechanical})
    async function run(label:string,saved?:PlacedBoard){
      stage='/pcb/'+label+'/open'
      let active=''
      return projectWindow(io,seen,pending=>{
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
        if(saved)return readPlacedPcb(target,saved,read)
        const transferred=await transferPcb(target,{read,record})
        if(!transferred.ok)return transferred
        const placed=await placePcb(target,{snapshot:transferred.value,...mechanical},{read,record})
        if(!offline&&placed.ok)await new Promise(resolve=>setTimeout(resolve,8000))
        return placed
      })
    }
    const saved=await run('saved')
    const result=saved.ok?await run('reopened',saved.value):saved
    if(!result.ok){record('pcb-stopped',{issues:result.issues,cleanup});return result}
    record('pcb-pass',result.value)
    return result
  }catch{
    if(dir)try{receipts(dir)('pcb-stopped',{stage,cleanup})}catch{}
    return cleanup?reject('CLEANUP_PENDING',stage,'operator','未确认独立窗口安全关闭，请核对会话后再继续'):
      reject('PCB_UNVERIFIED',stage,'operator','无法确认 PCB 输入、工程身份或保存结果，请检查本地回执')
  }
}
