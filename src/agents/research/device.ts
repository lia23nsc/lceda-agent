import {exact,parseDatum,reject,type Gate,type Datum,type EvidenceKind} from './fact.ts'
import type {PinMap} from '../open-design.ts'
export type Identity = {manufacturer:string, mpn:string, package:string}
export type DocumentV1 = {
  id:string, identity:Identity, sourceUrl:string, finalUrl:string, revision:string,
  sha256:string, fetchedAt:string, bytes:number, parserVersion:string
}
export type EvidenceV1 = {
  id:string, kind:EvidenceKind, field:string, raw:string, unit:string|null,
  documentId?:string, page?:number, locator?:string, conditions:string[],
  inputs:string[], ruleId?:string
}
export type PinV1 = {number:string, label:string, role:string,
  policy:'connect'|'allowed-open'|'must-open'|'pad-review', evidenceIds:string[]}
export type DeviceV1 = {
  version:1, identity:Identity, documentIds:string[], pins:PinV1[],
  limits:Record<string,Datum<number>>, requirements:Record<string,Datum<string>>,
  evidence:EvidenceV1[]
}
const text=(s:unknown):s is string=>typeof s==='string'&&!!s.trim()
const strings=(a:unknown):a is string[]=>Array.isArray(a)&&[...a].every(text)&&new Set(a).size===a.length
function identity(v:unknown):v is Identity{
  return exact(v,'manufacturer,mpn,package')&&Object.values(v).every(text)
}
export function matchIdentity(a:Identity,b:Identity){
  return identity(a)&&identity(b)&&(['manufacturer','mpn','package'] as const).every(k=>a[k].trim()===b[k].trim())
}
export function parseDevice(raw:unknown,documents:readonly DocumentV1[]):Gate<DeviceV1>{
  const fail=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','缺少适用的资料、条件或页码')
  if(!exact(raw,'version,identity,documentIds,pins,limits,requirements,evidence')||raw.version!==1||
    !identity(raw.identity)||!strings(raw.documentIds)||!raw.documentIds.length||
    !Array.isArray(raw.evidence)||!Array.isArray(raw.pins)||!raw.pins.length)return fail('/')
  const d=raw as unknown as DeviceV1
  const docs=new Map(documents.map(m=>[m.id,m]))
  if(docs.size!==documents.length)return fail('/documents')
  for(const id of d.documentIds){
    const m=docs.get(id)
    if(!m||!matchIdentity(m.identity,d.identity))return reject('PART_MISMATCH','/identity','research','型号或封装与资料不符')
    if(![m.revision,m.parserVersion,m.sourceUrl,m.finalUrl].every(text)||!Number.isFinite(Date.parse(m.fetchedAt))||
      !Number.isSafeInteger(m.bytes)||m.bytes<=0||!/^[a-f0-9]{64}$/.test(m.sha256))return fail('/documents')
  }
  const index=new Map<string,EvidenceKind>(), pending=new Map<string,string[]>()
  for(const e of d.evidence){
    if(!e||![e.id,e.field,e.raw].every(text)||index.has(e.id)||!strings(e.inputs)||!strings(e.conditions)||
      (e.unit!==null&&!text(e.unit)))return fail('/evidence')
    if(e.kind==='manufacturer'){
      if(!e.documentId||!d.documentIds.includes(e.documentId)||!e.page||!Number.isSafeInteger(e.page)||e.page<1||
        !text(e.locator)||!e.conditions.length||e.inputs.length)return fail('/evidence')
    }else if(e.kind!=='derived'||!text(e.ruleId)||!e.inputs.length)return fail('/evidence')
    pending.set(e.id,e.inputs)
  }
  while(pending.size){
    const count=pending.size
    for(const [id,refs] of pending)if(refs.every(k=>index.has(k))){
      index.set(id,refs.length?'derived':'manufacturer')
      pending.delete(id)
    }
    if(count===pending.size)return fail('/evidence/inputs')
  }
  const seen=new Set<string>()
  for(const p of d.pins){
    if(!exact(p,'number,label,role,policy,evidenceIds')||![p.number,p.label,p.role].every(text)||seen.has(p.number)||
      !['connect','allowed-open','must-open','pad-review'].includes(p.policy)||!strings(p.evidenceIds)||
      !p.evidenceIds.length||!p.evidenceIds.every(id=>d.evidence.some(e=>e.id===id&&e.field==='pins/'+p.number)))return fail('/pins')
    seen.add(p.number)
  }
  for(const key of ['limits','requirements'] as const){
    const fields=d[key]
    if(!fields||typeof fields!=='object'||Array.isArray(fields))return fail('/'+key)
    for(const [k,v] of Object.entries(fields)){
      const path='/'+key+'/'+k
      const r=parseDatum(v,(x):x is string|number=>key==='limits'?typeof x==='number':text(x),index,path)
      if(!r.ok||!text(k)||!r.value.evidenceIds.every(id=>d.evidence.some(e=>e.id===id&&e.field===k)))return fail(path)
    }
  }
  return {ok:true,value:structuredClone(d),warnings:[]}
}
export function comparePins(device:DeviceV1,actual:PinMap):Gate<PinMap>{
  const pins=new Map(actual.pins.map(p=>[p.number,p.name]))
  if(pins.size!==actual.pins.length||pins.size!==device.pins.length||
    device.pins.some(p=>pins.get(p.number)!==p.label))return reject('PIN_MISMATCH','/pins','research','核对全部脚号和名称')
  if(device.pins.some(p=>p.policy==='pad-review'))return reject('SOURCE_UNVERIFIED','/pins','research','补齐焊盘处理依据和官方库回读')
  return {ok:true,value:actual,warnings:[]}
}
