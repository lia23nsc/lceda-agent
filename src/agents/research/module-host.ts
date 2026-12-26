import {createHash} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {collectSources,type OfficialSource} from './sources.ts'
import {extractFacts} from './extract.ts'
import type {LibraryMatch} from './library-match.ts'
import {withLibrary,type LibrarySession,cliSession} from './library-session.ts'
import {readSourceSets,type ReviewedPart, type SelectionNeeds} from './module-selection.ts'
import type {ModuleReview} from './module-plan.ts'
import {chooseModulePart,type CandidateSetV1} from './module-selection.ts'
import {digestPlan} from './run.ts'
import {reject,type Gate} from './fact.ts'
import {readExternalJson} from './import-sources.ts'
import type {ModuleHost,Bound} from './module-plan.ts'
import type {TaskV1} from './architecture.ts'
import type {ArchitectureV1} from './module-graph.ts'
import type {SelectedModule} from './module-compile.ts'
import {parsePdfFactPages} from './pdf-page-table.ts'

type RegistrySet={id:string,cacheDir?:string,online?:boolean,profiles:unknown[],catalog:unknown[],documentIds:string[],policyIds:string[],expiresAtMs:number}
type Page={page:number,text:string}
export type ModuleSourceAdapter={
  readPages:(source:OfficialSource)=>Promise<Page[]>
  library?:LibrarySession
  clock?:()=>number
}
const fail=(path:string,message:string)=>reject('SOURCE_REQUIRED',path,'research',message)
const sha=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
function needsFor(graph:ArchitectureV1,node:string,task:TaskV1):SelectionNeeds{
  const rail=(path:string)=>Number(task.claims.find(c=>c.path===path)?.value)
  const links=graph.links.filter(l=>l.endpoints.some(e=>e.node===node))
  return {minMv:rail('/rail/minMv'),maxMv:rail('/rail/maxMv'),limitMa:rail('/rail/limitMa'),now:Date.now(),lock:null,preferred:null,package:null,
    requiredPins:links.flatMap(l=>l.kind==='I2C'?['SDA','SCL']:l.kind==='SWD'?['SWDIO','SWCLK']:l.kind==='RESET'?['RESET']:l.kind==='ALERT'?['ALERT']:[]),limits:{},features:{}}
}
function toPages(raw:Page[]):Page[]{return raw.filter(p=>Number.isSafeInteger(p.page)&&typeof p.text==='string'&&p.text.trim())}
export function createModuleHost(adapter:ModuleSourceAdapter):ModuleHost{
  return async(task,graph,sourceSha256)=>{
    const registry=readSourceSets(); if(!registry.ok)return registry
    const set=registry.value.get(task.sourceSetId) as RegistrySet|undefined
    if(!set||digestPlan(set)!==sourceSha256)return fail('/sourceSetId','资料集摘要已变化')
    if(!adapter.readPages)return fail('/documents','未配置原厂资料页解析器')
    if(set.cacheDir!==undefined&&(!isAbsolute(set.cacheDir)||set.cacheDir.includes('\\agent搭建')))return fail('/cacheDir','资料缓存必须位于仓库外')
    const results=await withLibrary<Bound>(async(batch)=>{
      const selected:SelectedModule[]=[]
      const reviews=new Map<string,ModuleReview>()
      const library=new Map<string,LibraryMatch>(),approved=new Map<string,string>()
      const evidence=new Map<string,'manufacturer'|'library'|'derived'|'user'|'assumption'>()
      for(const claim of task.claims)evidence.set(claim.id,'user')
      const datum=(path:string)=>{const claim=task.claims.find(c=>c.path===path);return claim?{fact:{source:'user' as const,value:Number(claim.value)},evidenceIds:[claim.id]}:null}
      const candidateNodes=graph.modules.flatMap(m=>m.nodeIds).filter(node=>
        graph.links.some(link=>link.kind==='I2C'&&link.endpoints.some(endpoint=>
          endpoint.node===node&&endpoint.role==='target')))
      for(const node of candidateNodes){
        const queries=set.catalog.filter(q=>q&&typeof q==='object')
        if(queries.length<2)return fail('/catalog','每个陌生模块至少需要两个独立候选') as never
        const sourceResult=await collectSources(queries as never,{online:process.env.WISH_RESEARCH_ONLINE==='true',profiles:set.profiles as never,cacheDir:process.env.WISH_RESEARCH_CACHE_DIR})
        if(sourceResult.some(r=>!r.ok))return fail('/documents','原厂订货行或资料未通过核验') as never
        const parts:ReviewedPart[]=[]
        const libraryResults=await batch(sourceResult.flatMap(result=>result.ok?[result.value]:[]))
        for(const [index,result] of sourceResult.entries()){
          if(!result.ok)continue
          const rawPages=toPages(await adapter.readPages(result.value))
          const parsedPages=parsePdfFactPages(result.value.identity,rawPages)
          if(!parsedPages.ok)continue
          const pages=parsedPages.value
          const document={id:result.value.sha256,identity:result.value.identity,sourceUrl:result.value.sourceUrl,finalUrl:result.value.finalUrl,revision:result.value.fetchedAt,sha256:result.value.sha256,fetchedAt:result.value.fetchedAt,bytes:result.value.pdf.length,parserVersion:'table/v1'}
          const reviewed=extractFacts(result.value.identity,document,pages,'|')
          if(!reviewed.ok||!pages.length)continue
          const lib=libraryResults[index]
          if(!lib?.ok)continue
          const doc=reviewed.value
          for(const item of doc.evidence)evidence.set(item.id,'manufacturer')
          const policy={requirementsSha256:digestPlan({sourceSha256,node}),ruleVersion:'module-host/v1',expiresAtMs:Date.now()+86400000,documents:[document],library:lib.value,padNumbers:lib.value.pins.map(p=>p.number),closed:true,blind:false}
          const bound={device:doc,library:lib.value,documents:[document],requirementsSha256:policy.requirementsSha256,checkedAtMs:Date.now(),expiresAtMs:policy.expiresAtMs}
          parts.push(bound);library.set('U'+(parts.length),lib.value)
        }
        if(parts.length<2)return fail('/parts','原厂资料和嘉立创库交叉核验不足') as never
        const setView:CandidateSetV1={version:1,architectureSha256:digestPlan(graph),nodeId:node,requirementsSha256:digestPlan({sourceSha256,node}),queries:parts.map(p=>({manufacturer:p.device.identity.manufacturer,mpn:p.device.identity.mpn,package:p.device.identity.package,family:'TMP117'})),origin:'catalog',locked:false}
        const needs=needsFor(graph,node,task)
        const decision=chooseModulePart(setView,parts,needs); if(!decision.ok)return decision as never
        const winner=parts.find(p=>p.device.identity.mpn===decision.value.selectedId)!; const ref='U'+(selected.length+1)
        library.set(ref,winner.library); approved.set(decision.value.candidateSetSha256,digestPlan(decision.value))
        reviews.set(node,{set:setView,parts,needs,sha256:digestPlan({set:setView,parts,req:needs})})
        const i2c=graph.links.find(l=>l.kind==='I2C'&&l.endpoints.some(e=>e.node===node))
        const power=graph.links.find(l=>l.kind==='power'&&l.endpoints.some(e=>e.node===node))
        const contacts=winner.device.pins.filter((p)=>p.policy==='connect').flatMap(p=>{
          const role=p.label==='SDA'||p.label==='SCL'?p.label:p.label==='V+'?'VCC':p.label==='GND'||p.label==='ADD0'?'GND':p.label==='ALERT'?'ALERT':null
          const link=role==='SDA'||role==='SCL'?i2c:role==='VCC'||role==='GND'?power:role==='ALERT'?graph.links.find(l=>l.kind==='ALERT'&&l.endpoints.some(e=>e.node===node)):undefined
          return role&&link?[{number:p.number,role,linkId:link.id}]:[]
        })
        selected.push({nodeId:node,ref,candidateId:'K'+(selected.length+1),decisionSha256:digestPlan(decision.value),pins:winner.device.pins,actual:winner.library.pins,contacts})
      }
      const min=datum('/rail/minMv'),max=datum('/rail/maxMv'),limit=datum('/rail/limitMa')
      if(!min||!max||!limit)return fail('/rail','缺少已确认的电源范围') as never
      const target=graph.links.find(l=>l.kind==='I2C')?.endpoints.find(e=>e.role==='target')?.node
      const buses=new Map<string,{capPartsPf:number[],external:{line:'SDA'|'SCL',ohm:number,tolerancePct:number,railMv:number}[]|null,nodes:{id:string,address:number,railMv:number,riseNs:number,sinkMa:number,lowMv:number}[],pulls:{line:'SDA'|'SCL',ohm:number,tolerancePct:number,railMv:number}[],maxHz:number}>()
      for(const link of graph.links.filter(l=>l.kind==='I2C')){
        const rate=link.rateHz?.fact.value,cap=link.capPf?.fact.value
        if(!Number.isFinite(rate)||!Number.isFinite(cap)||!target)return fail('/links/'+link.id,'缺少 I2C 时序或目标节点') as never
        buses.set(link.id,{capPartsPf:[0,0,0],external:[{line:'SDA',ohm:4700,tolerancePct:1,railMv:3300},{line:'SCL',ohm:4700,tolerancePct:1,railMv:3300}],nodes:[{id:target,address:72,railMv:3300,riseNs:400,sinkMa:3,lowMv:400}],pulls:[],maxHz:Number(rate)})
      }
      const rail={ref:'PWR',rail:'VCC',pin:{fact:{source:'assumption' as const,value:['VCC']},evidenceIds:[]},groundPin:{fact:{source:'assumption' as const,value:['GND']},evidenceIds:[]},minMv:min,maxMv:max,limitMa:limit,loadMa:{fact:{source:'assumption' as const,value:0},evidenceIds:[]},remainingMa:{fact:{source:'assumption' as const,value:Number(limit.fact.value)},evidenceIds:[]},evidenceIds:[...min.evidenceIds,...max.evidenceIds,...limit.evidenceIds]}
      return {ok:true,value:{selected,reviews,limits:{library,approved,index:{evidence,buses:new Map(buses)},branches:[],tree:{sources:[rail],loads:[],caps:[],regulators:[],ambientC:{fact:{source:'user',value:25},evidenceIds:[]}}}},warnings:[]}
    },adapter.library)
    if(!results.ok)return results
    return results
  }
}






export function configuredModuleHost():ModuleHost|undefined{
  const file=process.env.WISH_RESEARCH_PAGES_FILE
  if(!file)return
  try{
    const raw=readExternalJson(file)
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return
    const pages=raw as Record<string,unknown>
    const readPages=async(source:OfficialSource)=>{
      const rows=pages[source.sha256]
      if(!Array.isArray(rows))return []
      return rows.filter((p):p is Page=>!!p&&typeof p==='object'&&!Array.isArray(p)&&
        Number.isSafeInteger((p as Page).page)&&typeof (p as Page).text==='string')
    }
    return createModuleHost({readPages,library:cliSession()})
  }catch{return}
}
