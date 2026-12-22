import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import type {PinNet} from '../../lceda/schematic-netlist.ts'
import {acceptsDevice} from '../design-brief.ts'
import {bindActual} from './compile.ts'
import {matchIdentity} from './device.ts'
import {Knowledge} from './knowledge.ts'
import type {LibraryMatch} from './library-match.ts'
import {compileLogic} from './netlist.ts'
import type {ResearchPlan} from './plan.ts'
import {logicRequest,type Selection} from './selection.ts'
import {matchesPackage,validQuery} from './sources.ts'
import type {SupportMatch} from './support-library.ts'

type Options={dir?:string,clock?:()=>number,blind?:boolean}
type VerifiedDesign=Extract<ReturnType<typeof compileLogic>,{ok:true}>['value']
type Readback={sessionId:string,projectId:string,pageUuid:string,nets:PinNet[],erc:{errors:number,warnings:number},
  parts:(Pick<LibraryMatch,'manufacturer'|'mpn'|'lcsc'|'pins'> & {ref:string,
    frozen:Pick<LibraryMatch,'libraryUuid'|'deviceUuid'|'symbolUuid'|'footprintUuid'>})[]}
const hash=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex')

// Separate from ordinary query hits. Only the digest of the approved use and current evidence is persisted.
function index({brief,design,ref,candidates}:ResearchPlan,dir:string,now:number){
  const root=resolve(dir),rel=relative(realpathSync(resolve(import.meta.dirname,'../../..')),root)
  assert(dir.trim()&&!root.startsWith('\\\\')&&(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)))
  assert(realpathSync(root)===root&&lstatSync(root).isDirectory())
  const req=logicRequest(brief),part=design.parts.find(p=>p.ref===ref)
  assert(req.ok&&part&&part.purpose.trim()&&!brief.locks.length&&candidates.length>=2&&candidates.length<=4)
  assert(new Set(candidates.map(c=>c.query.family)).size===candidates.length)
  assert(new Set(candidates.map(c=>c.query.mpn)).size===candidates.length)
  const exclusions=brief.excluded.map(f=>f.value).sort()
  return candidates.map(candidate=>{
    const {query,source}=candidate,{family,...id}=query
    assert(validQuery(query)&&source.ok&&!exclusions.includes(family)&&!exclusions.includes(id.mpn))
    const {identity,order,sourceUrl,finalUrl,pdf,sha256,fetchedAt}=source.value,time=Date.parse(fetchedAt)
    assert(Number.isSafeInteger(now)&&time<=now&&now-time<7*86400000)
    assert(matchIdentity(id,identity)&&family===source.value.family&&order.count===5&&
      matchesPackage(req.value.package,order)&&matchesPackage(id.package,order))
    assert(Buffer.isBuffer(pdf)&&pdf.length&&hash(pdf)===sha256&&/^[a-f0-9]{64}$/.test(order.sha256))
    const key=hash(JSON.stringify([req.value,part.purpose,exclusions,query,order,sourceUrl,finalUrl,sha256]))
    const path=join(root,'experience-v1-'+key),stat=lstatSync(path,{throwIfNoEntry:false})
    assert(!stat||stat.isDirectory()&&realpathSync(path)===path)
    return {candidate,id,time,sha256,query:part.query,exists:!!stat,db:()=>new Knowledge(path,()=>now)}
  })
}

/** Change only the order in which selectPart will recheck the current candidates. */
export function rankExperience(plan:ResearchPlan,{dir,clock=Date.now,blind}:Options={}):ResearchPlan & {experienceHits:number}{
  const miss={...plan,experienceHits:0}
  if(!dir||blind)return miss
  try{
    const first:ResearchPlan['candidates']=[],rest:ResearchPlan['candidates']=[]
    for(const {candidate,id,query,exists,db} of index(plan,dir,clock())){
      const hit=exists&&db().lookup(id.mpn)
      if(hit&&hit.name===id.mpn&&acceptsDevice(plan.brief,query,id.mpn,hit.lcsc))first.push(candidate)
      else rest.push(candidate)
    }
    return {...plan,candidates:[...first,...rest],experienceHits:first.length}
  }catch{return miss}
}

const ordered=(nets:PinNet[])=>nets.map(({name,pins})=>({name,pins:[...pins].sort()})).sort((a,b)=>a.name.localeCompare(b.name))
function checked({library,compiled}:VerifiedDesign,{parts,nets,erc}:Readback){
  if(erc.errors!==0||erc.warnings!==0||!isDeepStrictEqual(ordered(nets),ordered(compiled.wiring.nets)))return false
  const identities=parts.map(p=>{
    const {manufacturer,mpn,lcsc,package:pkg,libraryUuid,deviceUuid,symbolUuid,footprintUuid}=library.get(p.ref)!
    assert(p.mpn===mpn&&p.lcsc===lcsc&&isDeepStrictEqual(p.frozen,{libraryUuid,deviceUuid,symbolUuid,footprintUuid}))
    assert(p.manufacturer===manufacturer||manufacturer==='TI'&&/^(?:TI|Texas Instruments|德州仪器)(?:\(德州仪器\))?$/i.test(p.manufacturer))
    return {ref:p.ref,identity:{manufacturer,mpn,package:pkg}}
  })
  return bindActual(compiled,identities,parts).ok
}

/** A saved and independently reopened design may suggest one candidate until the source expires. */
export function rememberExperience(plan:ResearchPlan,choice:Selection,verified:VerifiedDesign,
  {saved,reopened}:{saved:Readback,reopened:Readback},{dir,clock=Date.now,blind}:Options={}):boolean{
  if(!dir||blind)return false
  try{
    const {mpn,library:d,sha256}=choice.selected
    const row=index(plan,dir,clock()).find(r=>r.id.mpn===mpn)
    if(!row||choice.ref!==plan.ref||row.sha256!==sha256||row.id.manufacturer!==d.manufacturer)return false
    const support=[...verified.library].filter(([ref])=>ref!==choice.ref).map(([,v])=>v as SupportMatch)
    const rebuilt=compileLogic({...plan,choice,support})
    if(!rebuilt.ok||!isDeepStrictEqual(rebuilt.value,verified))return false
    if(!saved.projectId.trim()||saved.projectId!==reopened.projectId||!saved.pageUuid.trim()||saved.pageUuid!==reopened.pageUuid||
      !saved.sessionId.trim()||!reopened.sessionId.trim()||saved.sessionId===reopened.sessionId||
      !checked(verified,saved)||!checked(verified,reopened))return false
    const hit={name:mpn,lcsc:d.lcsc}
    row.db().remember(mpn,hit,{...hit,libraryKind:'official',pads:d.pads},row.time)
    return true
  }catch{return false}
}
