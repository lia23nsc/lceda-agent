import {createHash} from 'node:crypto'
import {invoke,listSessions,locateCli,openProject,runCli} from '../../lceda/cli.ts'
import {freshSessionProbe} from '../../tools/eda.ts'
import {exact,reject,type Gate} from './fact.ts'
import {matchLibrary,type LibraryMatch} from './library-match.ts'
import {matchesPackage,validQuery,type OfficialSource} from './sources.ts'

/** Methods return unwrapped CLI values. Never retry window creation or destruction. */
export type LibrarySession={
  list:()=>Promise<unknown>,open:()=>Promise<string>,
  invoke:(id:string,code:string)=>Promise<unknown>,close:(id:string)=>Promise<unknown>
}

function cliSession():LibrarySession{
  const cliPath=locateCli(process.env.LCEDA_CLI).path
  if(!cliPath)throw Error('CLI unavailable')
  const opts={cliPath,retries:0,timeoutMs:25000}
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

/** One result per source. Outside 1–4 entries, returns one INPUT_INVALID without invoking EDA. */
export async function checkLibraryBatch(sources:OfficialSource[],io?:LibrarySession):Promise<Gate<LibraryMatch>[]>{
  const size=Array.isArray(sources)&&sources.length>=1&&sources.length<=4?sources.length:0
  const block=(code:string,message:string)=>Array.from({length:size||1},()=>reject(code,'/library/session',
    code==='INPUT_INVALID'?'research':'operator',message))
  if(!size||![...sources].every(valid))return block('INPUT_INVALID','需 1–4 份完整且已核对的原厂资料')
  const batch=sources.map(s=>({...s,identity:{...s.identity},order:{...s.order}}))
  const changed=()=>block('IDENTITY_MISMATCH','无法确认新空白窗口身份，已停止操作')
  const unavailable=()=>block('SOURCE_UNVERIFIED','无法建立已登录的空白查询会话')
  let id:string
  try{
    io??=cliSession()
    const before=await sessions(io)
    if(!before)return changed()
    id=await io.open()
    if(typeof id!=='string'||!id.trim()||before.some(s=>s.sessionId===id))return changed()
  }catch{return unavailable()}

  const call=(code:string)=>io.invoke(id,code)
  const verify=async()=>await call(blank).catch(()=>false)===true
  let owned=await verify()
  if(!owned)return changed()
  let results:Gate<LibraryMatch>[]=[]
  try{
    const login=await call(freshSessionProbe)
    if(login==='occupied')owned=false
    if(login!=='ready')results=unavailable()
    else for(const source of batch){
      owned=await verify()
      if(!owned)break
      let result=await matchLibrary(source,call)
      if(!result.ok&&result.issues[0]?.code==='SOURCE_UNVERIFIED'){
        owned=await verify()
        if(!owned)break
        const retry=await matchLibrary(source,call)
        const first={...result.issues[0],code:'LIBRARY_READ_RETRIED',message:'首次只读查询未取得完整回执，已核对窗口并重试一次'}
        if(retry.ok)retry.warnings.push({...first,level:'warn'})
        else retry.issues.push(first)
        result=retry
      }
      results.push(result)
    }
  }catch{results=unavailable()}
  finally{
    if(!owned||!await verify())results=changed()
    else{
      const receipt=await io.close(id).catch(()=>undefined) as {status?:string,sessionId?:string}|undefined
      const after=await sessions(io)
      if(receipt?.status!=='closed'||receipt.sessionId!==undefined&&receipt.sessionId!==id||
        !after||after.some(s=>s.sessionId===id&&s.status!=='closed'))
        results=block('CLEANUP_PENDING','未确认新窗口已关闭，请检查嘉立创会话')
    }
  }
  return results
}
