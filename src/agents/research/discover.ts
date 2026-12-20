import {reject,type Gate} from './fact.ts'
import {matchIdentity,type Identity} from './device.ts'

export type Profile={manufacturer:string,hosts:string[],url:string,format:'rows'|'json'|'ti'}
export type Candidate={identity:Identity,productPage:string,url:string,locator:string,reason:string}

export function official(url:URL,hosts:string[]){
  return url.protocol==='https:'&&!url.port&&!url.username&&!url.password&&hosts.includes(url.hostname)
}
export async function discover(want:Identity,profiles:Profile[],readIndex:(url:string)=>Promise<string>):Promise<Gate<Candidate[]>>{
  const choices=new Map<string,Candidate>()
  const missing=()=>reject('SOURCE_UNVERIFIED','/target','research','缺少官方订货行或受支持的目录')
  for(const p of profiles.filter(p=>p.manufacturer===want.manufacturer)){
    try{
      if(!official(new URL(p.url),p.hosts))return missing()
      const body=await readIndex(p.url)
      const rows:unknown=p.format==='ti'?tiRows(body,p.url):p.format==='json'?JSON.parse(body):body.split(/\r?\n/).map(line=>{
        const [mpn,pkg,url,...rest]=line.split('|')
        return rest.length?null:{manufacturer:p.manufacturer,mpn,package:pkg,url}
      })
      if(!Array.isArray(rows))return missing()
      for(const [i,row] of rows.entries()){
        if(!row||typeof row.url!=='string'||!row.url.trim())continue
        const {manufacturer,mpn,package:pkg}=row
        const identity={manufacturer,mpn,package:pkg}
        if(!matchIdentity(identity,identity)||manufacturer!==p.manufacturer||
          (want.mpn&&mpn!==want.mpn)||(want.package&&pkg!==want.package))continue
        const link=new URL(row.url,p.url)
        if(!official(link,p.hosts))continue
        link.hash=''
        choices.set(JSON.stringify([identity,link.href]),{identity,productPage:p.url,url:link.href,
          locator:'row '+(i+1),reason:matchIdentity(want,identity)?'订货号与封装匹配':'需确认订货号或封装'})
      }
    }catch{return missing()}
  }
  if(!choices.size)return missing()
  if(want.mpn&&want.package&&choices.size>1)return reject('SOURCE_CONFLICT','/target','research','多个文档匹配')
  return {ok:true,value:[...choices.values()],warnings:want.mpn&&want.package?[]:[{
    code:'NEED_INPUT',level:'warn',message:'只列候选，需确认选择',path:'/target',remedy:'user',evidenceIds:[]}]}
}
function tiRows(body:string,url:string){
  const path=/^\/product\/([A-Za-z0-9-]+)\/part-details\/([A-Za-z0-9-]+)$/.exec(new URL(url).pathname)
  if(!path)return []
  const [,family,mpn]=path
  const matches=[...body.matchAll(/content="([^"]+) - [^"]*? in an? ([^"]+?) package with \d+ pins"/g)]
  const link='https://www.ti.com/lit/gpn/'+family
  if(!body.includes('href="'+link+'"'))return []
  return matches.filter(m=>m[1]===mpn).map(m=>({manufacturer:'TI',mpn,package:m[2],url:link}))
}
