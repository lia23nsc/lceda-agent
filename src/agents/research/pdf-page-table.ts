import {reject,type Gate} from './fact.ts'
import type {Identity} from './device.ts'

export type TextPage={page:number,text:string}

const header='MPN|Package|Kind|Field|Value|Unit|Condition'
const clean=(text:string)=>text.replace(/[‐‑‒–—]/g,'-').replace(/\s+/g,' ').trim()
const row=(identity:Identity,kind:string,field:string,value:string,unit:string,condition:string)=>
  [identity.mpn,identity.package,kind,field,value,unit,condition].join('|')

function pinRows(identity:Identity,text:string){
  const section=text.match(/Pin Configuration and Functions([\s\S]*?)(?:Specifications|$)/i)?.[1]??''
  const rows:string[]=[]
  for(const match of section.matchAll(/\b([A-Z][A-Z0-9+_]*)\s+(\d{1,3})\s+(?:[A-Z]\d+\s+)?([IO/—-]+)\s+/g)){
    const [,label,number,type]=match
    if(!label||!number||!type||type==='—')continue
    rows.push(row(identity,'pin',number,label,type,'connect'))
  }
  return rows
}

function operatingRows(identity:Identity,text:string){
  const section=text.match(/Recommended Operating Conditions([\s\S]*?)(?:Thermal Information|Electrical Characteristics|$)/i)?.[1]??''
  const supply=[...section.matchAll(/Supply voltage[\s\S]{0,180}?\b(\d+(?:\.\d+)?)\s+(?:\d+(?:\.\d+)?\s+)?(\d+(?:\.\d+)?)\s*V\b/gi)]
  const current=text.match(/I\s*Q[_ ]?ACTIV\s*E?[\s\S]{0,120}?(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*μ?A/i)
  if(!supply.length)return current?[row(identity,'operating','currentOperatingMaxMa',String(Number(current[2])/1000),'mA','active')]:[]
  const min=Math.min(...supply.map(m=>Number(m[1]))),max=Math.max(...supply.map(m=>Number(m[2])))
  if(!(min>0&&max>=min))return []
  const rows=[row(identity,'operating','vccOperatingMinMv',String(min*1000),'mV','recommended'),
    row(identity,'operating','vccOperatingMaxMv',String(max*1000),'mV','recommended')]
  if(current)rows.push(row(identity,'operating','currentOperatingMaxMa',String(Number(current[2])/1000),'mA','active'))
  return rows
}

/** Convert a text-layer PDF page extraction into the strict table consumed by extractFacts.
 * The parser only emits facts when a named datasheet section and complete rows are present.
 */
export function parsePdfFactPages(identity:Identity,pages:readonly TextPage[]):Gate<TextPage[]>{
  if(!Array.isArray(pages)||!pages.length||pages.some((p,i)=>p?.page!==i+1||typeof p.text!=='string'||!p.text.trim()))
    return reject('SOURCE_UNVERIFIED','/pages','research','PDF 页号或文本层不完整')
  const out=pages.map(p=>({page:p.page,text:header}))
  let pinCount=0,hasSupply=false
  for(const page of pages){
    const text=clean(page.text)
    const rows=[...pinRows(identity,text),...operatingRows(identity,text)]
    if(rows.length){
      const target=out[page.page-1]!
      target.text=[header,...rows].join('\n')
    }
    pinCount+=rows.filter(r=>r.split('|')[2]==='pin').length
    hasSupply ||= rows.some(r=>r.includes('vccOperating'))
  }
  if(pinCount<2||!hasSupply)return reject('SOURCE_UNVERIFIED','/pages','research','未找到完整引脚表和推荐供电范围')
  return {ok:true,value:out,warnings:[]}
}
