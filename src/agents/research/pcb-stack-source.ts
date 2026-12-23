import assert from 'node:assert/strict'
import type {LayerReadback} from '../../lceda/pcb-layers.ts'
import {exact,reject,type Gate} from './fact.ts'
import {sameThickness,verifyStack,verifyStackOrder,type StackInput} from './pcb-stack.ts'

export type PhysicalReading={phys:string[],stack:LayerReadback}
type Change={layerId:number,before:string,after:string}
type Preview={changes:Change[],expected:LayerReadback}
type Physical={material:string|null,thickness:number,permittivity:number,lossTangent:number,isKeepIsland:boolean,zIndex:number}
type StackRow=Physical & {layerId:number,layerType:string,kind:string}
const invalid=()=>reject('STACK_SOURCE','/phys','operator','需同刻完整的 4.1 物理行和官方 mil 叠层，层号、字段、层序或单位不符')

// v4.1 reports mil in the document and in getStackup. Do not infer this from the format guide alone.
function parsePhysical(line:string){
  assert(line.endsWith('|')&&!/[\r\n]/.test(line))
  const [header,body]=line.slice(0,-1).split('||')
  const h=JSON.parse(header),p:Physical=JSON.parse(body)
  assert(exact(h,'type,ticket,id')&&h.type==='LAYER_PHYS'&&Number.isSafeInteger(h.ticket)&&typeof h.id==='string')
  const id=JSON.parse(h.id)
  assert(Array.isArray(id)&&id.length===2&&id[0]===h.type&&Number.isSafeInteger(id[1]))
  assert(exact(p,'material,thickness,permittivity,lossTangent,isKeepIsland,zIndex')&&
    (p.material===null||typeof p.material==='string')&&typeof p.isKeepIsland==='boolean'&&Number.isSafeInteger(p.zIndex)&&
    [p.thickness,p.permittivity,p.lossTangent].every(v=>Number.isFinite(v)&&v>=0))
  // Accept only an unambiguous SDK row. JSON.parse alone would silently discard duplicate keys.
  assert(`${JSON.stringify(h)}||${JSON.stringify(p)}|`===line)
  return {id:id[1] as number,ticket:h.ticket,header,p,before:line}
}

/** Pure preview for a fresh, empty 4.1 coupon. The expected stack is synthetic and never a readback receipt. */
export function planStackChanges(input:StackInput,reading:PhysicalReading):Gate<Preview>{
  try{
    const {stack,phys}=reading,order=verifyStackOrder(input,stack)
    if(!order.ok)return order
    const {copper,dielectrics}=order.value,expected=structuredClone(stack)
    const observed=expected.stackup as {unit:string,layers:StackRow[],totalThickness:number}
    const rows=observed.layers
    assert(observed.unit==='mil'&&Array.isArray(phys)&&phys.length===rows.length)
    const parsed=phys.map(parsePhysical),records=new Map(parsed.map(r=>[r.id,r]))
    assert(records.size===rows.length&&new Set(parsed.map(r=>r.ticket)).size===rows.length)
    assert(Number.isFinite(observed.totalThickness)&&Math.abs(rows.reduce((s,l)=>s+l.thickness,0)-observed.totalThickness)<1e-8)
    const changes:Change[]=[]
    let seq=0,prev=-Infinity
    for(const [index,row] of rows.entries()){
      const {layerId}=row,record=records.get(layerId)
      assert(record&&records.delete(layerId))
      const {p,before,header}=record
      for(const k of Object.keys(p) as (keyof Physical)[]){
        const a=p[k],b=row[k]
        // 4.1 serializes copper and substrate thickness to 0.001 mil. Keep the SDK values for verification.
        if(k==='thickness'&&(row.kind==='copper'||row.kind==='dielectric')&&typeof b==='number'&&a===Number(b.toFixed(3)))continue
        assert(typeof a==='number'&&typeof b==='number'?Math.abs(a-b)<1e-10:a===b)
      }
      if(row.kind==='other')continue
      const i=Math.floor(seq/2),gap=seq%2===1
      assert(p.thickness>0&&p.zIndex>=prev)
      // On the observed 4.1 blank board the first dielectric and the first inner copper both have zIndex 1001.
      if(p.zIndex===prev)assert(seq===2&&prev===1001&&layerId===copper[1].layerId)
      prev=p.zIndex
      const d=dielectrics[i],c=copper[i]
      if(gap){
        assert(row.kind==='dielectric'&&row.layerType==='SUBSTRATE'&&layerId===361+i&&d)
        p.material=d.material;p.permittivity=d.dk
      }else assert(row.kind==='copper'&&layerId===c.layerId)
      const target=(gap?d:c).mm
      if(!sameThickness(p.thickness*0.0254,target))p.thickness=Number((target/0.0254).toFixed(3))
      if(seq)p.zIndex=Math.max(p.zIndex,rows[index-1].zIndex+1)
      seq++
      const after=`${header}||${JSON.stringify(p)}|`
      if(after!==before)changes.push({layerId,before,after})
      Object.assign(row,p)
    }
    observed.totalThickness=rows.reduce((s,l)=>s+l.thickness,0)
    const verified=verifyStack(input,expected)
    if(!verified.ok)return verified
    return {ok:true,value:{changes,expected},warnings:verified.warnings}
  }catch{return invalid()}
}

/** Only replace complete matching records. The caller must guard the live document, then save and verifyStack on reopen. */
export function prepareStackSource(input:StackInput,reading:PhysicalReading,source:string):Gate<Preview & {source:string}>{
  const plan=planStackChanges(input,reading)
  if(!plan.ok)return plan
  try{
    const remaining=new Set(reading.phys),changes=new Map(plan.value.changes.map(c=>[c.before,c.after]))
    const patched=source.replace(/[^\r\n]+/g,line=>{
      if(!line.includes('LAYER_PHYS'))return line
      assert(remaining.delete(line))
      return changes.get(line)??line
    })
    assert(!remaining.size)
    return {...plan,value:{...plan.value,source:patched}}
  }catch{return invalid()}
}
