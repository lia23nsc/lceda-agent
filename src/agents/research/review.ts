import {parseDevice,matchIdentity,type DeviceV1,type DocumentV1} from './device.ts'
import type {RequestV1} from './request.ts'
import {extractFacts} from './extract.ts'
import {isDeepStrictEqual} from 'node:util'

export function requiredFields(kind:RequestV1['kind']){
  return ['vccOperatingMinMv','vccOperatingMaxMv','rateOperatingMaxBps','bypassOperatingNf',
    ...(kind==='can'?['txdOperatingVihMv','txdOperatingVilMv','rxdOperatingVohMv','rxdOperatingVolMv','startup']:['address'])]
}
export function reviewFacts(request:RequestV1,device:DeviceV1,documents:DocumentV1[],required:string[]){
  const verified:string[]=[],unknown:string[]=[],conflicts:string[]=[],manual:string[]=[]
  const parsed=parseDevice(device,documents)
  const {target,manufacturer,package:pkg}=request
  const matches=matchIdentity(device.identity,{manufacturer:manufacturer.fact.value??'',mpn:target.fact.value??'',package:pkg.fact.value??''})
  if(!matches||!parsed.ok||[target,manufacturer,pkg].some(v=>v.fact.source==='assumption'))conflicts.push('identity/evidence')
  else{
    const doc=documents.find(m=>m.id===device.documentIds[0])!
    const header='MPN|Package|Kind|Field|Value|Unit|Condition'
    const separator=device.evidence[0]?.raw.includes('|')?'|':'\t'
    const replay=extractFacts(device.identity,doc,[{page:1,text:[header.replaceAll('|',separator),...device.evidence.map(e=>e.raw)].join('\n')}],separator)
    if(!replay.ok||device.documentIds.length!==1)conflicts.push('source')
    else{
      const pins=(d:DeviceV1)=>d.pins.map(({number,label,role,policy})=>({number,label,role,policy}))
      if(!isDeepStrictEqual(pins(device),pins(replay.value))||device.pins.some(p=>p.policy==='pad-review'))conflicts.push('pins')
      for(const k of required){
        const v=device.limits[k]??device.requirements[k]
        const original=replay.value.limits[k]??replay.value.requirements[k]
        if(!v||v.fact.source!=='rule')unknown.push(k)
        else if(!original||original.fact.value!==v.fact.value)conflicts.push(k)
        else verified.push(k)
      }
    }
  }
  return {ready:required.length>0&&verified.length===required.length&&!conflicts.length,verified,unknown,conflicts,manual,total:required.length}
}

// Reviewed text layout. Other revisions must be qualified separately.
export const shtDigest='8db4a43f17149b76811cfb504caaeca4ef844ddc710cb9b45905c51c7ddfe3c2'
export function parseShtPages(pages:{page:number,text:string}[],digest:string){
  if(digest!==shtDigest||pages.length!==25||pages.some((p,i)=>p.page!==i+1||!p.text.includes('Version 7.3')))
    throw Error('SOURCE_UNVERIFIED revision')
  const evidence:{page:number,field:string,line:number,raw:string}[]=[]
  function row(page:number,field:string,pattern:RegExp){
    const hits=pages[page-1].text.split('\n').map((raw,i)=>({raw,line:i+1,match:raw.trim().match(pattern)})).filter(x=>x.match)
    if(hits.length!==1)throw Error('SOURCE_CONFLICT '+field)
    const {raw,line,match}=hits[0]
    evidence.push({page,field,line,raw})
    return match!
  }
  const supply=row(9,'supply',/^Supply voltage VDD\s+([\d.]+)\s+[\d.]+\s+([\d.]+) V -$/)
  const order=row(22,'order',/^(SHT40-AD1B-R3)\s+.*?(0x[\da-f]+) I2C addr/i)
  row(15,'package',/\(DFN\) package/)
  row(11,'mode',/modes are standard, fast mode, and fast mode plus/)
  row(17,'pad',/die pad is not directly connected to any pin/)
  const labels:Record<number,string>={}
  for(const role of ['SDA','SCL','VDD','VSS']){
    const pin=row(17,role,new RegExp('^([1-4])\\s+'+role+'\\s'))
    if(labels[Number(pin[1])])throw Error('PIN_MISMATCH')
    labels[Number(pin[1])]=role
  }
  return {digest,revision:'7.3',manufacturer:'Sensirion',package:'DFN',model:order[1],
    minV:Number(supply[1]),maxV:Number(supply[2]),address:Number(order[2]),labels,evidence}
}

import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
export function readShtDocument(file:string){
  const hash=()=>createHash('sha256').update(readFileSync(file)).digest('hex')
  if(hash()!==shtDigest)throw Error('SOURCE_UNVERIFIED digest')
  const script=fileURLToPath(new URL('../../../scripts/research-pages.py',import.meta.url))
  const data=execFileSync('uv',['run','--offline','--with','pypdf==7.4.2','python',script,file],
    {timeout:35000,maxBuffer:16000000,encoding:'utf8'})
  return parseShtPages(JSON.parse(data),hash())
}
