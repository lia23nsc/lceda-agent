import {isDeepStrictEqual} from 'node:util'
import {invoke} from '../../lceda/cli.ts'
import {pageGuard,type LcedaContext} from '../../lceda/workflow.ts'
import type {PinMap} from '../open-design.ts'
import {bindActual,type compileProposal} from './compile.ts'
import type {LibraryMatch} from './library-match.ts'

export interface VerifiedDesign {
  compiled:Extract<ReturnType<typeof compileProposal>,{ok:true}>['value']
  library:ReadonlyMap<string,LibraryMatch>
}

export function frozenIds({libraryUuid,deviceUuid,symbolUuid,footprintUuid}:LibraryMatch){
  return {libraryUuid,deviceUuid,symbolUuid,footprintUuid}
}

export function bindPins({compiled,library}:VerifiedDesign,maps:PinMap[]){
  const selected=maps.map(({ref})=>{
    const {manufacturer,mpn,package:pkg}=library.get(ref)!
    return {ref,identity:{manufacturer,mpn,package:pkg}}
  })
  const bound=bindActual(compiled,selected,maps)
  if(!bound.ok)throw Error('实际器件或引脚与核准方案不符')
  return bound.value
}

// Snapshot before the first asynchronous operation. A caller changing a Map must not retarget a write.
export function lockDesign(input:VerifiedDesign):VerifiedDesign{
  const {compiled,library}=structuredClone(input)
  const {parts}=compiled.plan
  const proposal=new Map(compiled.parts.map(p=>[p.ref,p]))
  if(!parts.length||parts.length!==library.size||parts.length!==compiled.mapping.size||
    proposal.size!==parts.length||compiled.parts.length!==parts.length)throw Error('核准清单不完整')
  const nets=new Map(compiled.wiring.nets.flatMap(n=>n.pins.map(key=>[key,n.name] as const)))
  bindPins({compiled,library},parts.map(({ref,query})=>{
    const d=library.get(ref),part=proposal.get(ref),candidate=compiled.mapping.get(ref)
    if(!part||!candidate?.source||candidate.id!==part.spec||candidate.query!==query||
      candidate.pins.some(({number})=>{
        const expected=part.pins[number]
        return nets.get(ref+'.'+number)!==(expected==='NC'?undefined:expected)
      }))
      throw Error('核准方案与逐脚网表不符 '+ref)
    if(!d||d.mpn!==query||!/^C[1-9]\d*$/.test(d.lcsc)||d.libraryUuid==='project'||d.pads!==d.pins.length||
      !Object.values(frozenIds(d)).every(id=>typeof id==='string'&&id.trim()))throw Error('锁定库身份不完整 '+ref)
    return {ref,pins:d.pins}
  }))
  return {compiled,library}
}

type Target=Pick<LcedaContext,'sessionId'|'projectId'|'cliPath'> & {pageUuid:string}
type Row=PinMap & {id:string,mpn:string,manufacturer:string,lcsc:string,frozen:ReturnType<typeof frozenIds>}
export type InstanceBinding={componentId:string,frozen:Row['frozen'],instance:Row['frozen']}

/** Resolve project-local aliases only through the receipt of the original placement. */
export function verifyInstance(id:string,actual:Row['frozen'],d:LibraryMatch,binding?:InstanceBinding){
  const source=frozenIds(d)
  if(!binding)return isDeepStrictEqual(actual,source)
  if(!id||binding.componentId!==id||!isDeepStrictEqual(binding.frozen,source)||
    !isDeepStrictEqual(binding.instance,actual)||actual.libraryUuid!==source.libraryUuid)return false
  const keys=['deviceUuid','symbolUuid','footprintUuid'] as const
  return isDeepStrictEqual(source,actual)||keys.every(k=>/^[a-f0-9]{32}$/i.test(source[k])&&/^[a-f0-9]{16}$/i.test(actual[k]))&&
    new Set(keys.map(k=>actual[k])).size===3
}

/** A project may reuse a symbol or footprint, but its alias cannot refer to two source assets. */
export function consistentInstances(bindings:Iterable<InstanceBinding>){
  const forward=new Map<string,string>(),reverse=new Map<string,string>()
  for(const {frozen,instance} of bindings){
    for(const field of ['deviceUuid','symbolUuid','footprintUuid'] as const){
      const source=frozen.libraryUuid+'/'+field+'/'+frozen[field],alias=field+'/'+instance[field]
      if(forward.has(source)&&forward.get(source)!==alias||reverse.has(alias)&&reverse.get(alias)!==source)return false
      forward.set(source,alias)
      reverse.set(alias,source)
    }
  }
  return true
}

// Only the two host-bound IDs cross into this fixed, read-only SDK script.
function probe(ctx:Target){return `
  ${pageGuard(ctx)}
  await guard();
  if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)return null;
  await guard();
  const parts=[];
  for(const c of await eda.sch_PrimitiveComponent.getAll('part')){
    const id=c.getState_PrimitiveId?.()??c.primitiveId;
    const d=c.getState_Component?.()??c.component;
    const s=c.getState_Symbol?.()??c.symbol,f=c.getState_Footprint?.()??c.footprint;
    if(!id||!d?.libraryUuid||s?.libraryUuid!==d.libraryUuid||f?.libraryUuid!==d.libraryUuid||
      (c.getState_Supplier?.()??c.supplier)!=='LCSC')return null;
    const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
    parts.push({id,ref:c.getState_Designator?.()??c.designator,
      manufacturer:c.getState_Manufacturer?.()??c.manufacturer,mpn:c.getState_ManufacturerId?.()??c.manufacturerId,
      lcsc:c.getState_SupplierId?.()??c.supplierId,
      frozen:{libraryUuid:d.libraryUuid,deviceUuid:d.uuid,symbolUuid:s.uuid,footprintUuid:f.uuid},
      pins:pins.map(p=>({number:p.getState_PinNumber?.()??p.pinNumber,name:p.getState_PinName?.()??p.pinName}))});
    await guard();
  }
  await guard();
  return parts;
`}

/** Run once after save and once after reopening the original page. Do not activate another document. */
export async function verifyPlaced(ctx:Target,input:VerifiedDesign,read?:(code:string)=>Promise<unknown>,bindings?:ReadonlyMap<string,InstanceBinding>){
  const verified=lockDesign(input),{projectId,pageUuid,sessionId,cliPath}=ctx
  const placed=structuredClone(bindings)
  try{
    if(!sessionId||placed&&(placed.size!==verified.library.size||!consistentInstances(placed.values())))throw Error()
    const code=probe(ctx)
    const response=read?{ok:true,value:await read(code)}:await invoke(sessionId,code,{cliPath,retries:0})
    const rows=response.value as Row[]
    if(!response.ok||!Array.isArray(rows)||rows.length!==verified.library.size||
      new Set(rows.map(p=>p.id)).size!==rows.length)throw Error()
    const parts=verified.compiled.plan.parts.map(({ref})=>{
      const p=rows.find(r=>r.ref===ref),d=verified.library.get(ref)!
      if(!p?.id||p.lcsc!==d.lcsc||p.mpn!==d.mpn||placed&&!placed.has(ref)||!verifyInstance(p.id,p.frozen,d,placed?.get(ref))||
        p.manufacturer!==d.manufacturer&&!(d.manufacturer==='TI'&&/^(?:TI|Texas Instruments|德州仪器)(?:\(德州仪器\))?$/i.test(p.manufacturer)))throw Error()
      const pins=p.pins.map(({number,name})=>({number,name})).sort((a,b)=>a.number.localeCompare(b.number,'en',{numeric:true}))
      return {ref,manufacturer:p.manufacturer,mpn:p.mpn,lcsc:p.lcsc,frozen:frozenIds(d),pins,
        ...(placed?{componentId:p.id,instance:p.frozen}:{})}
    })
    bindPins(verified,parts)
    return {projectId,pageUuid,parts}
  }catch{throw Error('原工程图页、器件身份或实际引脚未通过核验')}
}
