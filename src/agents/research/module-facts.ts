import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {parseDevice,type DeviceV1,type DocumentV1,type Identity} from './device.ts'
import {extractFacts} from './extract.ts'
import {reject,type Gate} from './fact.ts'

type Source={document:DocumentV1,bytes:Buffer}
type Required={minMv:number,maxMv:number,pins:string[],fields:Record<string,string>}
type FieldRead={identity:Identity,field:string,value:string|number,unit:string|null,documentId:string,page:number,
  locator:string,quote:string,conditions:string[],parserVersion:string}
const fail=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','核对原始字节、表头、工况、页码和封装脚表')
const header='MPN|Package|Kind|Field|Value|Unit|Condition'
function readTable(identity:Identity,{document,bytes}:Source):Gate<DeviceV1>{
  if(document.parserVersion!=='table/v1'||bytes.length!==document.bytes||
    createHash('sha256').update(bytes).digest('hex')!==document.sha256)return fail('/document')
  const vertical=new Set<number>(),pages=[]
  for(const [i,page] of bytes.toString('utf8').split('\f').entries()){
    const rows=page.trim().split(/\r?\n/).map(r=>r.split('|'))
    if(page.includes('�')||rows.some(row=>row.length!==rows[0]!.length))return fail('/pages')
    if(rows[0]!.join('|')===header)pages.push({page:i+1,text:page})
    else if(rows.map(row=>row[0]).join('|')===header){
      vertical.add(i+1)
      pages.push({page:i+1,text:rows[0]!.map((_,j)=>rows.map(row=>row[j]).join('|')).join('\n')})
    }else return fail('/pages')
  }
  const parsed=extractFacts(identity,document,pages,'|')
  if(parsed.ok)for(const e of parsed.value.evidence)if(vertical.has(e.page!))e.locator=e.locator!.replace('row','column')
  return parsed
}

// Model locations are optional cross-checks. Only bytes from the reviewed source supply facts.
export function reviewFields(identity:Identity,sources:Source[],required:Required,reads:FieldRead[]):Gate<DeviceV1>{
  const out:DeviceV1={version:1,identity,documentIds:[],pins:[],limits:{},requirements:{},evidence:[]}
  const values=new Map<string,unknown>(),locations:FieldRead[]=[]
  for(const source of sources){
    const result=readTable(identity,source)
    if(!result.ok)return result
    const d=result.value
    out.documentIds.push(source.document.id)
    for(const e of d.evidence){
      const pin=d.pins.find(p=>p.evidenceIds.includes(e.id))
      const datum=d.limits[e.field]??d.requirements[e.field]
      const value=pin?.label??datum?.fact.value
      if(value==null)return fail('/'+e.field)
      const record={value,role:pin?.role,conditions:e.conditions}
      if(values.has(e.field)&&!isDeepStrictEqual(values.get(e.field),record))
        return reject('SOURCE_CONFLICT','/'+e.field,'research','原始资料不一致',
          [...out.evidence.filter(x=>x.field===e.field).map(x=>x.id),e.id])
      values.set(e.field,record)
      locations.push({identity,field:e.field,value,unit:e.unit,documentId:e.documentId!,page:e.page!,
        locator:e.locator!,quote:e.raw,conditions:e.conditions,parserVersion:source.document.parserVersion})
      out.evidence.push(e)
      const existing=out.pins.find(p=>p.number===pin?.number)??out.limits[e.field]??out.requirements[e.field]
      if(existing)existing.evidenceIds.push(e.id)
      else if(pin)out.pins.push(pin)
      else if(d.limits[e.field])out.limits[e.field]=d.limits[e.field]!
      else out.requirements[e.field]=d.requirements[e.field]!
    }
  }
  if(!Array.isArray(reads)||reads.some(r=>!locations.some(l=>isDeepStrictEqual(l,r))))return fail('/reads')
  if(!isDeepStrictEqual([...required.pins].sort(),out.pins.map(p=>p.number).sort()))return fail('/pins')
  for(const [field,condition] of Object.entries(required.fields)){
    if(!condition||!locations.some(l=>l.field===field&&l.conditions[1]===condition))return fail('/'+field)
  }
  const lo=out.limits.vccOperatingMinMv?.fact.value,hi=out.limits.vccOperatingMaxMv?.fact.value
  if(!required.fields.vccOperatingMinMv||!required.fields.vccOperatingMaxMv||lo==null||hi==null||
    !(Number.isFinite(required.minMv)&&Number.isFinite(required.maxMv)&&lo<=required.minMv&&
      required.minMv<=required.maxMv&&required.maxMv<=hi))return fail('/supply')
  return parseDevice(out,sources.map(s=>s.document))
}
