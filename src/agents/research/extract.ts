import {matchIdentity,parseDevice,type Identity,type DocumentV1,type DeviceV1,type PinV1} from './device.ts'
import {reject,type Gate} from './fact.ts'

export function extractFacts(identity:Identity,document:DocumentV1,pages:{page:number,text:string}[],separator:'|'|'\t'):Gate<DeviceV1>{
  const fail=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','缺少完整表头、单位或适用条件')
  if(!matchIdentity(identity,document.identity))return fail('/identity')
  const device:DeviceV1={version:1,identity,documentIds:[document.id],pins:[],limits:{},requirements:{},evidence:[]}
  const seen=new Set<string>()
  for(const [i,page] of pages.entries()){
    if(page.page!==i+1||!page.text.trim())return fail('/pages/'+i)
    const lines=page.text.trim().split(/\r?\n/)
    if(lines[0].split(separator).join('|')!=='MPN|Package|Kind|Field|Value|Unit|Condition')return fail('/pages/'+i)
    for(const [j,line] of lines.slice(1).entries()){
      const cells=line.split(separator).map(s=>s.trim())
      if(cells.length!==7||cells.some(s=>!s))return fail('/pages/'+i)
      const [mpn,pkg,kind,key,value,unit,condition]=cells
      if(mpn!==identity.mpn||pkg!==identity.package)continue
      const field=kind==='pin'?'pins/'+key:key
      if(seen.has(field))return reject('SOURCE_CONFLICT','/'+field,'research','重复字段需核对工况')
      seen.add(field)
      const id=document.id+'/'+page.page+'/'+(j+2)
      const evidenceIds=[id]
      if(kind==='pin'){
        if(!['must-open','connect','allowed-open','pad-review'].includes(condition))return fail(field)
        device.pins.push({number:key,label:value,role:unit,policy:condition as PinV1['policy'],evidenceIds})
      }else{
        if(!/^[a-z][a-zA-Z0-9]+$/.test(key)||key in Object.prototype)return fail(field)
        if(kind==='requirement'&&unit==='-')device.requirements[key]={fact:{source:'rule',value},evidenceIds}
        else{
          if(!['absolute','operating','typical'].includes(kind)||!key.toLowerCase().includes(kind)||
            !/^-?[0-9]+(\.[0-9]+)?$/.test(value))return fail(field)
          const scale=key.endsWith('Mv')?(unit==='V'?1000:unit==='mV'?1:0):
            key.endsWith('Ma')?(unit==='mA'?1:['µA','μA','uA'].includes(unit)?0.001:0):
            key.endsWith('Nf')?(unit==='uF'?1000:unit==='nF'?1:0):
            key.endsWith('Bps')?(unit==='kbps'?1000:unit==='bps'?1:0):0
          if(!scale||!Number.isFinite(Number(value)*scale))return fail(field)
          device.limits[key]={fact:{source:'rule',value:Number(value)*scale},evidenceIds}
        }
      }
      device.evidence.push({id,field,kind:'manufacturer',documentId:document.id,page:page.page,
        locator:'row '+(j+2),raw:line,unit:kind==='pin'||unit==='-'?null:unit,conditions:[pkg,condition],inputs:[]})
    }
  }
  return parseDevice(device,[document])
}
