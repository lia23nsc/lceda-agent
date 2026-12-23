import {createHash} from 'node:crypto'
import {invoke,listSessions,locateCli,openProject,runCli} from '../../lceda/cli.ts'
import {freshSessionProbe} from '../../tools/eda.ts'
import {exact,reject,type Gate} from './fact.ts'
import {findSupport,type SupportMatch,type SupportSpec} from './support-library.ts'
import {matchLibrary,type LibraryMatch} from './library-match.ts'
import {matchesPackage,validQuery,type OfficialSource} from './sources.ts'

/** Methods return unwrapped CLI values. Never retry window creation or destruction. */
export type LibrarySession={
  list:()=>Promise<unknown>,open:()=>Promise<string>,
  invoke:(id:string,code:string)=>Promise<unknown>,close:(id:string)=>Promise<unknown>
}

export function cliSession(options:{timeoutMs?:number}={}):LibrarySession{
  const cliPath=locateCli(process.env.LCEDA_CLI).path
  if(!cliPath)throw Error('CLI unavailable')
  const opts={cliPath,retries:0,timeoutMs:options.timeoutMs??25000}
  function value(r:{ok:boolean,value?:unknown}){
    if(r.ok!==true)throw Error('CLI call failed')
    return r.value
  }
  return {
    list:async()=>value(await listSessions(opts)),
    open:async()=>{
      const r=await openProject('',opts)
      if(!r.ok||!r.sessionId)throw Error('Open failed')
      return r.sessionId
    },
    invoke:async(id,code)=>value(await invoke(id,code,opts)),
    close:async id=>value(await runCli(['session','close','--session',id,'--destroy','true'],opts))
  }
}

function valid(s:OfficialSource){
  if(!exact(s,'identity,family,sourceUrl,finalUrl,order,pdf,sha256,fetchedAt,cached')||
    !exact(s.identity,'manufacturer,mpn,package')||!exact(s.order,'productPage,locator,pkg,code,count,sha256'))return false
  const {identity,order,family,pdf}=s
  return validQuery({...identity,family})&&!/^C\d+$/i.test(identity.mpn)&&typeof order.pkg==='string'&&
    (order.code===null||typeof order.code==='string')&&matchesPackage(identity.package,order)&&
    [s.sourceUrl,s.finalUrl,order.productPage].every(x=>typeof x==='string'&&/^https:\/\/[^/\s]+\//.test(x))&&
    typeof order.locator==='string'&&order.locator.trim()&&/^[a-f0-9]{64}$/.test(order.sha256)&&
    Number.isFinite(Date.parse(s.fetchedAt))&&typeof s.cached==='boolean'&&Buffer.isBuffer(pdf)&&
    pdf.subarray(0,5).equals(Buffer.from('%PDF-'))&&pdf.subarray(-1024).includes('%%EOF')&&
    createHash('sha256').update(pdf).digest('hex')===s.sha256
}

async function sessions(io:LibrarySession){
  const rows=await io.list().catch(()=>undefined)
  if(Array.isArray(rows)&&[...rows].every(s=>typeof s?.sessionId==='string'&&s.sessionId.trim()&&typeof s.status==='string'))return rows
}

const blank=`const p=await eda.dmt_Project.getCurrentProjectInfo();
  return p==null&&await eda.dmt_Project.getReadyState()==='notLoaded';`

type Batch=(sources:OfficialSource[])=>Promise<Gate<LibraryMatch>[]>
type Lookup=(spec:SupportSpec)=>Promise<Gate<SupportMatch>>
type Read=(code:string)=>Promise<unknown>
const sizeOf=(a:OfficialSource[])=>Array.isArray(a)&&a.length>=1&&a.length<=4?a.length:0

/** Queries use the guarded read callback. Never retry a conflict or an unconfirmed write. */
export async function readPartOnceMore<T>(lookup:()=>Promise<Gate<T>>):Promise<Gate<T>>{
  const result=await lookup()
  if(result.ok||result.issues[0]?.code!=='SOURCE_UNVERIFIED')return result
  const retry=await lookup()
  const first={...result.issues[0],code:'LIBRARY_READ_RETRIED',message:'首次只读查询未取得完整回执，已核对窗口并重试一次'}
  if(retry.ok)retry.warnings.push({...first,level:'warn'})
  else retry.issues.push(first)
  return retry
}

/** Open on the first validated query, after model work. Discard the entire result if cleanup is uncertain. */
export async function withLibrary<T>(work:(batch:Batch,lookup:Lookup,invokeRead:Read)=>Promise<Gate<T>>,io?:LibrarySession):Promise<Gate<T>>{
  const block=(code:string,message:string)=>reject(code,'/library/session','operator',message)
  const changed=()=>block('IDENTITY_MISMATCH','无法确认新空白窗口身份，已停止操作')
  let id='',owned=false,ended=false
  let opening:Promise<void>|undefined
  const verify=async()=>await io!.invoke(id,blank).catch(()=>false)===true
  const lost=Error('session changed')
  async function start(){
    io??=cliSession()
    const before=await sessions(io)
    if(!before)throw lost
    const next=await io.open()
    if(typeof next!=='string'||!next.trim()||before.some(s=>s.sessionId===next))throw lost
    id=next
    owned=await verify()
    if(!owned)throw lost
    const login=await io.invoke(id,freshSessionProbe)
    if(login==='occupied')owned=false
    if(login!=='ready')throw Error('login')
  }
  async function read(code:string){
    if(ended||!owned||!await verify()){
      owned=false
      throw lost
    }
    return io!.invoke(id,code)
  }
  const batch:Batch=async sources=>{
    const size=sizeOf(sources)
    if(!size||![...sources].every(valid))return Array.from({length:size||1},()=>
      reject('INPUT_INVALID','/library/session','research','需 1–4 份完整且已核对的原厂资料'))
    const copy=sources.map(s=>({...s,identity:{...s.identity},order:{...s.order}}))
    if(!ended)await (opening??=start())
    const results:Gate<LibraryMatch>[]=[]
    for(const source of copy){
      const result=await readPartOnceMore(()=>matchLibrary(source,read))
      if(!owned)throw lost
      results.push(result)
    }
    return results
  }
  let result:Gate<T>
  try{result=await work(batch,spec=>findSupport(spec,read),async code=>{
    // Cache even a failed launch/login. A read retry must never repeat window creation or skip login.
    if(!ended)await (opening??=start())
    return read(code)
  })}
  catch(e){result=e===lost?changed():block('SOURCE_UNVERIFIED','无法建立已登录的空白查询会话')}
  ended=true
  if(!id)return result
  if(!owned||!await verify())return changed()
  const receipt=await io!.close(id).catch(()=>undefined) as {status?:string,sessionId?:string}|undefined
  const after=await sessions(io!)
  if(receipt?.status!=='closed'||receipt.sessionId!==undefined&&receipt.sessionId!==id||
    !after||after.some(s=>s.sessionId===id&&s.status!=='closed'))
    return block('CLEANUP_PENDING','未确认新窗口已关闭，请检查嘉立创会话')
  return result
}

export async function checkLibraryBatch(sources:OfficialSource[],io?:LibrarySession):Promise<Gate<LibraryMatch>[]>{
  const size=sizeOf(sources)
  const result=await withLibrary(async batch=>({ok:true,value:await batch(sources),warnings:[]}),io)
  return result.ok?result.value:Array.from({length:size||1},()=>result)
}
