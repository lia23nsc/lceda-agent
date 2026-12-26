import type {UserEvidence} from './request.ts'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {exact,reject,type Gate} from './fact.ts'
import {collectSources,validQuery,type SourceOptions,type SourceQuery} from './sources.ts'
import type {SystemConditions} from './system-plan.ts'

type Imported={queries:SourceQuery[],fetchedAt:string}
const repo=resolve(import.meta.dirname,'../../..')

function outside(dir:string){
  const path=resolve(dir),rel=relative(repo,path)
  assert(dir.trim()&&!path.startsWith('\\\\')&&(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)))
  assert(realpathSync(path)===path&&lstatSync(path).isDirectory())
  return path
}

function readSibling(root:string,file:unknown,max:number){
  assert(typeof file==='string'&&file.length<=255&&!/[\\/:\x00-\x1f]|[. ]$/.test(file))
  assert(!/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(file))
  const path=join(root,file),stat=lstatSync(path)
  assert(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=max&&realpathSync(path)===path)
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    const opened=fstatSync(fd)
    assert(opened.isFile()&&opened.nlink===1&&opened.dev===stat.dev&&opened.ino===stat.ino&&opened.size===stat.size)
    const bytes=Buffer.alloc(stat.size)
    assert(readSync(fd,bytes,0,bytes.length,0)===bytes.length&&fstatSync(fd).size===stat.size)
    return bytes
  }finally{closeSync(fd)}
}

export function readExternalJson(path:string):unknown{
  return JSON.parse(readSibling(outside(dirname(path)),basename(path),65536).toString().replace(/^\uFEFF/,''))
}

/** Read only sibling PDFs. planSystem validates the conditions and both reviewed digests before model or EDA use. */
export function readSystemInput(path:string):Gate<{conditions:SystemConditions,documents:{controller:Buffer,sensor:Buffer}}>{
  try{
    const root=outside(dirname(path)),raw=readExternalJson(path)
    assert(exact(raw,'version,conditions,documents')&&raw.version===1&&exact(raw.documents,'controller,sensor'))
    const pdf=(name:unknown)=>{
      assert(typeof name==='string'&&/\.pdf$/i.test(name))
      return readSibling(root,name,25*1024*1024)
    }
    const {controller,sensor}=raw.documents
    return {ok:true,value:{conditions:raw.conditions as SystemConditions,documents:{controller:pdf(controller),sensor:pdf(sensor)}},warnings:[]}
  }catch{return reject('INPUT_INVALID','/system','user','请核对仓外系统条件 JSON、版本和同目录的两份已授权 PDF')}
}

/** Replay an operator-supplied TI bundle. SHA checks consistency, not the publisher's identity. */
export async function importSources(indexPath:string,cacheDir:string,clock:()=>number=Date.now):Promise<Gate<Imported>>{
  try{
    const root=outside(dirname(indexPath)),cache=outside(cacheDir)
    const raw=readExternalJson(indexPath)
    assert(exact(raw,'version,fetchedAt,items')&&raw.version===1&&Array.isArray(raw.items)&&raw.items.length>=1&&raw.items.length<=4)
    const {fetchedAt}=raw,now=clock()
    assert(typeof fetchedAt==='string'&&Number.isFinite(now))
    const time=Date.parse(fetchedAt),iso=new Date(time).toISOString()
    assert(fetchedAt===iso||fetchedAt===iso.replace('.000Z','Z'))
    if(time>now||now-time>=7*86400000)return reject('SOURCE_REQUIRED','/fetchedAt','operator','请提供近七天内取得的资料，按整批最早获取时间填写')

    const queries:SourceQuery[]=[],files=new Map<string,{bytes:Buffer,hash:string,type:string}>()
    function add(meta:unknown,url:string,pdf:boolean){
      assert(exact(meta,'url,file,sha256')&&meta.url===url&&typeof meta.sha256==='string')
      const bytes=readSibling(root,meta.file,(pdf?25:2)*1024*1024)
      const hash=createHash('sha256').update(bytes).digest('hex')
      assert(hash===meta.sha256.toLowerCase()&&(!files.has(url)||files.get(url)?.hash===hash))
      files.set(url,{bytes,hash,type:pdf?'application/pdf':'text/html'})
    }
    for(const item of raw.items){
      assert(exact(item,'query,order,pdf')&&validQuery(item.query)&&item.query.manufacturer==='TI')
      const q=item.query
      assert(!queries.some(other=>other.mpn===q.mpn))
      add(item.order,`https://www.ti.com/product/${q.family}/part-details/${q.mpn}`,false)
      add(item.pdf,`https://www.ti.com/lit/gpn/${q.family}`,true)
      queries.push(q)
    }
    // The transport has no network fallback. Validate all orders before writing any cache entry.
    const transport:NonNullable<SourceOptions['transport']>=async url=>{
      const file=files.get(url.href)
      assert(file)
      return {address:'93.184.216.34',status:200,type:file.type,body:[file.bytes]}
    }
    const checked=await collectSources(queries,{online:true,transport,cacheDir:cache,clock:()=>now,importedAt:time})
    let oldest=iso
    for(const result of checked){
      if(!result.ok)return result
      if(result.value.fetchedAt<oldest)oldest=result.value.fetchedAt
    }
    return {ok:true,value:{queries,fetchedAt:oldest},warnings:[]}
  }catch{return reject('INPUT_INVALID','/import','operator','请核对仓外目录、索引格式、资料文件、来源地址及 SHA-256')}
}

// Only the host chooses the confirmation file. Task data cannot redirect this read.
export function readConfirmations(path:string|undefined):ReadonlyMap<string,UserEvidence>{
  const index=new Map<string,UserEvidence>()
  if(!path)return index
  const list=readExternalJson(path)
  assert(Array.isArray(list))
  for(const c of list){
    assert(exact(c,'id,taskId,revision,path,value,origin')&&typeof c.id==='string'&&!index.has(c.id)&&
      exact(c.origin,'kind')&&c.origin.kind==='confirmation')
    index.set(c.id,c as UserEvidence)
  }
  return index
}
