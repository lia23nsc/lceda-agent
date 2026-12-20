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
