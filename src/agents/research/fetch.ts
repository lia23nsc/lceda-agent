import {official} from './discover.ts'
import {lookup} from 'node:dns/promises'
import {get} from 'node:https'
import {isIPv4} from 'node:net'
import {createHash,randomUUID} from 'node:crypto'
import {join,resolve} from 'node:path'
import {linkSync,lstatSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import type {Identity} from './device.ts'

type Reply={address:string,status:number,type:string,body:AsyncIterable<Buffer>|Buffer[],length?:number,location?:string,close?:()=>void}
type Transport=(url:URL,signal:AbortSignal)=>Promise<Reply>
function publicAddress(a:string){
  if(!isIPv4(a))return false
  const [x,y]=a.split('.').map(Number)
  return x>0&&x<224&&![10,127].includes(x)&&!(x===100&&y>=64&&y<=127)&&
    !(x===169&&y===254)&&!(x===172&&y>=16&&y<=31)&&!(x===192&&[0,88,168].includes(y))&&
    !(x===198&&[18,19,51].includes(y))&&!(x===203&&y===0)
}
const pinned:Transport=async(url,signal)=>{
  const {address}=await lookup(url.hostname,{family:4})
  if(!publicAddress(address))throw Error('非公网目标')
  return new Promise((resolve,reject)=>{
    get(url,{signal,agent:false,family:4,lookup:(_host,_opts,cb)=>cb(null,address,4)},r=>{
      if(r.socket.remoteAddress!==address){r.destroy();reject(Error('地址变化'));return}
      resolve({address,status:r.statusCode??0,body:r,type:r.headers['content-type']??'',location:r.headers.location,
        length:r.headers['content-length']===undefined?undefined:Number(r.headers['content-length']),close:()=>r.destroy()})
    }).on('error',()=>reject(Error('资料请求失败')))
  })
}
export async function fetchOfficial(url:string,policy:{online:boolean,hosts:string[],pdf:boolean},transport:Transport=pinned){
  if(!policy.online)throw Error('离线')
  const signal=AbortSignal.timeout(30000)
  const limit=(policy.pdf?25:2)*1024*1024
  let current=new URL(url)
  const visited=new Set<string>()
  async function run(){
    for(let i=0;i<=3;i++){
      signal.throwIfAborted()
      if(!official(current,policy.hosts)||visited.has(current.href))throw Error('非法来源或循环')
      visited.add(current.href)
      const r=await transport(current,signal)
      try{
        if(!publicAddress(r.address))throw Error('非公网地址')
        if([301,302,303,307,308].includes(r.status)&&r.location){current=new URL(r.location,current);continue}
        const type=r.type.split(';')[0].toLowerCase()
        if(r.status!==200||!(policy.pdf?type==='application/pdf':['application/json','text/plain','text/html'].includes(type)))throw Error('响应不匹配')
        let size=0
        const chunks:Buffer[]=[]
        for await(const chunk of r.body){
          signal.throwIfAborted()
          size+=chunk.length
          if(size>limit)throw Error('超过上限')
          chunks.push(chunk)
        }
        const bytes=Buffer.concat(chunks)
        if(!size||(r.length!==undefined&&r.length!==size))throw Error('长度异常')
        if(policy.pdf?(!bytes.subarray(0,5).equals(Buffer.from('%PDF-'))||!bytes.subarray(-1024).includes('%%EOF')):
          /<input[^>]+password/i.test(bytes.toString()))throw Error('内容异常')
        return {bytes,sourceUrl:url,finalUrl:current.href}
      }finally{r.close?.()}
    }
    throw Error('重定向超限')
  }
  return Promise.race([run(),new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(Error('超时')),{once:true}))])
}
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
export function cacheDocument(bytes:Buffer,metadata:{identity:Identity,revision:string},root:string){
  if(realpathSync(root)!==resolve(root)||lstatSync(root).isSymbolicLink())throw Error('缓存路径异常')
  function put(data:Buffer){
    const path=join(root,hash(data))
    const temp=join(root,randomUUID())
    writeFileSync(temp,data,{flag:'wx'})
    try{linkSync(temp,path)}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    finally{unlinkSync(temp)}
    if(!lstatSync(path).isFile()||!readFileSync(path).equals(data))throw Error('缓存损坏')
    return path
  }
  const path=put(bytes),sha256=hash(bytes)
  const index=put(Buffer.from(JSON.stringify({...metadata,sha256,bytes:bytes.length})))
  return {path,sha256,index}
}
