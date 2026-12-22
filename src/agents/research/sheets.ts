import {isDeepStrictEqual as same} from 'node:util'
import type {Box} from '../../lceda/body-collision.ts'
import type {PinNet} from '../../lceda/schematic-netlist.ts'
import {auditSheet,sheetArea,type SheetIntent} from '../../lceda/schematic-sheet.ts'
import type {PinMap} from '../open-design.ts'
import {sheetPositions} from '../sheet-placement.ts'
import {reject,type Gate} from './fact.ts'
import {frozenIds,lockDesign,type VerifiedDesign} from './placed.ts'

type Module={id:string,refs:string[]}
type Endpoint={name:string,pin:string}
type Part=PinMap & ReturnType<typeof frozenIds>&{lcsc:string,mpn:string,x:number,y:number}
export type SheetPage={id:string,area:Box,modules:Module[],parts:Part[],nets:PinNet[],unused:string[],endpoints:Endpoint[]}
export type SheetPlan={pages:SheetPage[],links:{name:string,endpoints:{page:string,pin:string}[]}[]}
export type SheetInput={design:VerifiedDesign,modules:Module[],frame:Box,frozen?:SheetPage[],separate?:boolean}
type Target={projectId:string,schematicUuid:string,pageUuid:string}
// target and intent are the original, host-owned bindings. Everything else is a fresh page read.
export type SheetReadback=Target & Pick<SheetPage,'id'|'parts'|'nets'|'unused'|'endpoints'> & {
  target:Target,intent:SheetIntent,snapshot:Parameters<typeof auditSheet>[0]
}

const order=(a:string,b:string)=>a.localeCompare(b,'en',{numeric:true})||(a<b?-1:a>b?1:0)
const byId=(a:{id:string},b:{id:string})=>order(a.id,b.id)
const sortedPins=(pins:PinMap['pins'])=>[...pins].sort((a,b)=>order(a.number,b.number))
const sortedNets=(nets:PinNet[])=>nets.map(n=>({...n,pins:[...n.pins].sort(order)})).sort((a,b)=>order(a.name,b.name))

/** Pack complete modules in stable, largest-first order. The existing placement solver decides fit. */
export function planSheets({design,modules,frame,frozen=[],separate=false}:SheetInput):Gate<SheetPlan>{
  let path='/sheets'
  try{
    const {compiled,library}=lockDesign(design),area=sheetArea(frame)
    const parts=new Map(compiled.plan.parts.map(p=>[p.ref,p]))
    const groups=new Map<string,Module>(),unassigned=new Set(parts.keys())
    for(const {id,refs} of modules){
      if(!id.trim()||groups.has(id)||!Array.isArray(refs)||!refs.length||!refs.every(ref=>unassigned.delete(ref)))
        return reject('MODULE_INVALID',path,'proposal','模块和位号须唯一，并覆盖核准清单')
      groups.set(id,{id,refs:[...refs].sort(order)})
    }
    if(unassigned.size)return reject('MODULE_INVALID',path,'proposal','仍有器件未分配模块')
    const layout=(batch:Module[])=>{
      const list=batch.flatMap(m=>m.refs).sort(order).map(ref=>parts.get(ref)!)
      const coords=sheetPositions(list,area)
      return list.map(({ref},i)=>{
        const d=library.get(ref)!
        return {ref,mpn:d.mpn,lcsc:d.lcsc,...frozenIds(d),...coords[i],pins:sortedPins(d.pins)}
      })
    }
    const batches=new Map<string,Module[]>(),locked=new Set<string>()
    for(const page of frozen){
      path='/sheets/frozen'
      if(!/^P[1-9]\d*$/.test(page.id)||batches.has(page.id)||!page.modules.length||separate&&page.modules.length>1)throw Error()
      const batch=page.modules.map(m=>{
        const group=groups.get(m.id)
        if(!group||!groups.delete(m.id))throw Error()
        return group
      })
      locked.add(page.id)
      batches.set(page.id,batch)
    }
    let next=1
    for(const group of [...groups.values()].sort((a,b)=>b.refs.length-a.refs.length||byId(a,b))){
      path='/modules/'+group.id
      const fit=!separate&&[...batches].find(([id,batch])=>{
        if(locked.has(id))return false
        try{layout([...batch,group]);return true}catch{return false}
      })
      if(fit){fit[1].push(group);continue}
      try{layout([group])}catch{return reject('MODULE_TOO_LARGE',path,'proposal','单模块无法安全放入图框，请明确子模块边界')}
      while(batches.has('P'+next))next++
      batches.set('P'+next++,[group])
    }

    const pages:SheetPage[]=[...batches].map(([id,batch])=>({id,area:{...area},modules:batch.sort(byId),
      parts:layout(batch),nets:[],unused:[],endpoints:[]})).sort(byId)
    const owner=new Map(pages.flatMap(page=>page.parts.map(p=>[p.ref,page] as const)))
    const pageOf=(pin:string)=>owner.get(pin.split('.')[0])!
    const links:SheetPlan['links']=[]
    for(const {name,pins} of sortedNets(compiled.wiring.nets)){
      const targets=new Set(pins.map(pageOf))
      for(const page of targets){
        const local=pins.filter(pin=>pageOf(pin)===page)
        page.nets.push({name,pins:local})
        if(targets.size>1)for(const pin of local)page.endpoints.push({name,pin})
      }
      if(targets.size>1)links.push({name,endpoints:pins.map(pin=>({page:pageOf(pin).id,pin}))})
    }
    for(const pin of [...compiled.wiring.unused].sort(order))pageOf(pin).unused.push(pin)
    for(const old of frozen)if(!same(old,pages.find(p=>p.id===old.id)))
      return reject('FROZEN_CHANGED','/sheets/'+old.id,'operator','冻结页的器件、连线或图框已变化')
    return {ok:true,value:{pages,links},warnings:[]}
  }catch{return reject('SHEET_INVALID',path,'operator','请检查图框、锁定器件和冻结页面')}
}

/** Verify both sides of each boundary. Never use the union of page labels as the official full netlist. */
export function verifySheets(input:SheetInput,plan:SheetPlan,actual:SheetReadback[],global:PinNet[]):Gate<true>{
  const expected=planSheets(input)
  if(!expected.ok)return expected
  let path='/sheets'
  const fail=()=>reject('SHEET_MISMATCH',path,'operator','图页身份、器件、支线或跨页连接与核准方案不符')
  try{
    if(!same(plan,expected.value)||!Array.isArray(actual)||actual.length!==plan.pages.length)return fail()
    const declared=sortedNets(input.design.compiled.wiring.nets)
    if(!same(sortedNets(global),declared))return reject('NETLIST_MISMATCH','/global','operator','完整网表与逐脚声明不符')
    const {projectId,schematicUuid}=actual[0],seen=new Set<string>(),merged=new Map<string,string[]>()
    for(const page of plan.pages){
      path='/sheets/'+page.id
      const row=actual.find(r=>r.id===page.id)
      if(!row||!projectId.trim()||!schematicUuid.trim()||!row.pageUuid.trim()||seen.has(row.pageUuid)||
        row.projectId!==projectId||row.schematicUuid!==schematicUuid||!same(row.target,{projectId,schematicUuid,pageUuid:row.pageUuid}))return fail()
      seen.add(row.pageUuid)
      const parts=row.parts.map(p=>({...p,pins:sortedPins(p.pins)})).sort((a,b)=>order(a.ref,b.ref))
      if(!same(parts,page.parts)||!same(sortedNets(row.nets),page.nets)||
        !same([...row.unused].sort(order),page.unused)||
        !same([...row.endpoints].sort((a,b)=>order(a.name,b.name)||order(a.pin,b.pin)),page.endpoints))return fail()
      const {intent,snapshot}=row
      if(!same(intent.area,page.area)||intent.partCount!==page.parts.length||!intent.expectedRoutes.length||
        !same([...snapshot.labels].sort(order),[...intent.expectedLabels].sort(order)))return fail()
      const names=page.nets.map(n=>n.name)
      for(const observed of [snapshot.labels,snapshot.paths?.map(p=>p.net)])
        if(!same([...new Set(observed)].sort(order),names))return fail()
      auditSheet(snapshot,page.area,page.parts.length,intent.expectedLabels,intent.expectedRoutes)
      for(const {name,pins} of row.nets)merged.set(name,[...merged.get(name)??[],...pins])
    }
    path='/global'
    if(!same(sortedNets([...merged].map(([name,pins])=>({name,pins}))),declared))return fail()
    return {ok:true,value:true,warnings:[]}
  }catch{return fail()}
}
