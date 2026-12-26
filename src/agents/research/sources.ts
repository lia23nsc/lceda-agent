import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {orderLink} from './cross.ts'
import {matchIdentity,type Identity} from './device.ts'
import {discover,official,type Profile} from './discover.ts'
import {exact,reject,type Gate} from './fact.ts'
import {cacheDocument,fetchOfficial} from './fetch.ts'

export type SourceQuery=Identity & {family:string}
export type SourceOptions={
  online?:boolean,profiles?:Profile[],transport?:Parameters<typeof fetchOfficial>[2],
  cacheDir?:string,clock?:()=>number,importedAt?:number
}
export type OfficialSource={
  identity:Identity,family:string,sourceUrl:string,finalUrl:string,
  order:{productPage:string,locator:string,pkg:string,code:string|null,count:number|null,sha256:string},
  pdf:Buffer,sha256:string,fetchedAt:string,cached:boolean
}

const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex')
const tiHosts=['www.ti.com']
type Resource={bytes:Buffer,sha256:string,finalUrl:string,fetchedAt:string,cached:boolean}
type Read=(url:string,hosts:string[],pdf:boolean,identity:Identity)=>Promise<Resource>
class MissingSource extends Error {}
class SourceConflict extends Error {}
const fresh=(time:number,now:number)=>Number.isSafeInteger(time)&&Number.isSafeInteger(now)&&time<=now&&now-time<7*86400000

function cacheRoot(dir:string){
  const root=realpathSync(dir)
  const rel=relative(realpathSync(resolve(import.meta.dirname,'../../..')),root)
  if(root!==resolve(dir)||!lstatSync(root).isDirectory()||!(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)))
    throw Error('需使用仓外缓存目录')
  return root
}

function fromCache(root:string,key:string,hosts:string[],pdf:boolean,now:number):Resource|undefined{
  try{
    const index=join(root,key+'.json'),stat=lstatSync(index)
    if(!stat.isFile()||stat.size>65536)return
    const {entry,digest}=JSON.parse(readFileSync(index,'utf8'))
    if(entry.key!==key||hash(JSON.stringify(entry))!==digest)return
    const {sha256,finalUrl,time,size}=entry
    if(!fresh(time,now)||!official(new URL(finalUrl),hosts)||
      typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))return
    const file=join(root,sha256),info=lstatSync(file)
    if(!info.isFile()||info.size!==size||!size||size>(pdf?25:2)*1024*1024)return
    const bytes=readFileSync(file)
    if(hash(bytes)!==sha256||pdf&&(!bytes.subarray(0,5).equals(Buffer.from('%PDF-'))||!bytes.subarray(-1024).includes('%%EOF')))return
    return {bytes,sha256,finalUrl,fetchedAt:new Date(time).toISOString(),cached:true}
  }catch{return}
}

// 任务内共享原始字节和失败结果，订货行与请求的比对每次重新执行。
function reader(opts:SourceOptions,deferred:(()=>void)[]):Read{
  const root=opts.cacheDir===undefined?undefined:cacheRoot(opts.cacheDir)
  const pending=new Map<string,Promise<Resource>>()
  const clock=opts.clock??Date.now
  return (url,hosts,pdf,identity)=>{
    const key=hash(JSON.stringify(['sources-v1',url,hosts,pdf]))
    async function load(){
      const hit=root&&fromCache(root,key,hosts,pdf,clock())
      if(hit&&opts.importedAt===undefined)return hit
      // An opt-in for a model request does not grant permission to crawl a product site.
      if(!opts.online||hosts===tiHosts&&!opts.transport)throw new MissingSource()
      const {bytes,finalUrl}=await fetchOfficial(url,{hosts,pdf,online:opts.online===true},opts.transport)
      const time=opts.importedAt??clock(),sha256=hash(bytes)
      if(hit){
        if(hit.sha256!==sha256)throw new SourceConflict()
        return hit
      }
      if(root){
        const save=()=>{
          cacheDocument(bytes,{identity,revision:'raw-sha256:'+sha256},root)
          const entry={key,time,sha256,size:bytes.length,finalUrl}
          const temp=join(root,randomUUID())
          writeFileSync(temp,JSON.stringify({entry,digest:hash(JSON.stringify(entry))}),{flag:'wx',mode:0o600})
          renameSync(temp,join(root,key+'.json'))
        }
        if(opts.importedAt===undefined)save()
        else deferred.push(save)
      }
      return {bytes,finalUrl,sha256,fetchedAt:new Date(time).toISOString(),cached:false}
    }
    if(!pending.has(key))pending.set(key,load())
    return pending.get(key)!
  }
}

export function validQuery(q:unknown):q is SourceQuery{
  return exact(q,'manufacturer,mpn,package,family')&&Object.values(q).every(v=>
    typeof v==='string'&&v.length<=100&&v.trim()!==''&&!/[:/\\\x00-\x1f]/.test(v))&&
    typeof q.mpn==='string'&&typeof q.family==='string'&&q.mpn.startsWith(q.family)&&
    (q.manufacturer!=='TI'||[q.mpn,q.family].every(s=>/^[A-Z0-9][A-Z0-9-]*$/.test(s)))
}

// 只接受订货行中实际出现的封装，允许 SOT-23 与 SOT23 的拼写差异。
export function matchesPackage(requested:string,row:Pick<OfficialSource['order'],'pkg'|'code'|'count'>){
  const parse=(s:string)=>{
    const normalized=s.trim().replace('（','(').replace('）',')').replace(/_[A-Z0-9.-]+$/i,'')
    const m=/^([A-Z][A-Z0-9-]*)(?:\s*\(([A-Z0-9]+)\))?$/.exec(normalized)
    if(!m)return
    const name=m[1].replace(/^SOT(?=\d)/,'SOT-')
    const pins=/^((?:SOT|SC)-\d+|(?!SOT-|SC-)[A-Z]+)-(\d+)$/.exec(name)
    return {base:pins?.[1]??name,count:pins?Number(pins[2]):null,code:m[2]}
  }
  const want=parse(requested),actual=parse(row.pkg)
  const sameBase=want&&actual&&(want.base===actual.base||want.count===null&&actual.base===want.base+'-'+row.count)
  return want&&actual&&sameBase&&row.count!==null&&Number.isSafeInteger(row.count)&&row.count>0&&
    [want,actual].every(x=>(!x.code||x.code===row.code)&&(x.count===null||x.count===row.count))
}

async function collectOne(q:SourceQuery,path:string,read:Read,profiles:Profile[]):Promise<Gate<OfficialSource>>{
  if(!validQuery(q))return reject('INPUT_INVALID',path,'proposal','只接受制造商、完整订货号、封装和系列')
  const {family,...identity}=q
  let hosts=tiHosts,sourceUrl:string,order:OfficialSource['order'],page:Resource
  if(q.manufacturer==='TI'){
    const productPage=`https://www.ti.com/product/${family}/part-details/${q.mpn}`
    page=await read(productPage,hosts,false,identity)
    try{
      const row=orderLink(page.finalUrl,page.bytes.toString())
      if(row.mpn!==q.mpn||row.family!==family)return reject('IDENTITY_MISMATCH',path,'research','原厂页面指向其他订货号或系列',[page.sha256])
      if(!matchesPackage(q.package,row))return reject('PART_MISMATCH',path+'/package','research','封装、封装码或脚数不符',[page.sha256])
      sourceUrl=row.url
      order={productPage,locator:'meta '+row.mpn,pkg:row.pkg,code:row.code,count:row.count,sha256:page.sha256}
    }catch{return reject('SOURCE_CONFLICT',path,'research','无法确认唯一的原厂订货行和手册链接',[page.sha256])}
  }else{
    const trusted=profiles.filter(p=>p.manufacturer===q.manufacturer&&p.format!=='ti')
    const policy=(url:string)=>trusted.find(p=>p.url===url)!.hosts
    // 先保留同一订货号的全部封装，防止精确过滤隐藏另一条冲突记录。
    const found=await discover({...identity,package:''},trusted,async url=>(await read(url,policy(url),false,identity)).bytes.toString())
    if(!found.ok)return reject('SOURCE_UNVERIFIED',path,'research','未找到受支持的原厂订货行')
    if(found.value.length!==1)return reject('SOURCE_CONFLICT',path,'research','同一订货号对应多种封装或手册')
    const [row]=found.value
    if(!matchIdentity(identity,row.identity))return reject('PART_MISMATCH',path+'/package','research','原厂封装不符')
    hosts=policy(row.productPage)
    page=await read(row.productPage,hosts,false,identity)
    sourceUrl=row.url
    order={productPage:row.productPage,locator:row.locator,pkg:row.identity.package,code:null,count:null,sha256:page.sha256}
  }
  const doc=await read(sourceUrl,hosts,true,identity)
  return {ok:true,warnings:[],value:{identity,family,order,sourceUrl,finalUrl:doc.finalUrl,pdf:doc.bytes,
    sha256:doc.sha256,fetchedAt:doc.fetchedAt,cached:doc.cached}}
}

/** 按输入顺序逐项取证。数量不在 1–4 内时仅返回一个 /candidates 阻塞，默认禁止联网。 */
export async function collectSources(input:readonly SourceQuery[],opts:SourceOptions={}):Promise<Gate<OfficialSource>[]>{
  if(!Array.isArray(input)||input.length<1||input.length>4)return [reject('INPUT_INVALID','/candidates','proposal','需提出 1–4 个候选')]
  if(opts.importedAt!==undefined&&(!opts.online||!opts.transport||!fresh(opts.importedAt,(opts.clock??Date.now)())))
    return input.map((_,i)=>reject('INPUT_INVALID','/candidates/'+i,'operator','导入需要本地回放和近七天的原始获取时间'))
  const results:Gate<OfficialSource>[]=[],deferred:(()=>void)[]=[]
  let read:Read
  try{read=reader(opts,deferred)}
  catch{return input.map((_,i)=>reject('INPUT_INVALID','/candidates/'+i,'operator','请提供仓库外已存在的缓存目录'))}
  for(const [i,q] of input.entries()){
    const path='/candidates/'+i
    try{results.push(await collectOne(q,path,read,opts.profiles??[]))}
    catch(e){results.push(e instanceof SourceConflict
      ?reject('SOURCE_CONFLICT',path,'operator','已有缓存与导入资料不符，请核实来源和版本')
      :e instanceof MissingSource
      ?reject('SOURCE_REQUIRED',path,'research','请提供有权使用的原厂订货资料和手册，已有缓存缺失、损坏或过期')
      :reject('SOURCE_UNVERIFIED',path,'research','原厂资料不可用或未通过校验'))}
  }
  // Imported batches are validated together, including conflicts with any shared PDF.
  if(deferred.length&&results.every(r=>r.ok)){
    try{for(const save of deferred)save()}
    catch{return input.map((_,i)=>reject('SOURCE_UNVERIFIED','/candidates/'+i,'operator','无法写入资料缓存'))}
  }
  return results
}
