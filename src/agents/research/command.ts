import {planModuleDesign,type ModuleHost} from './module-plan.ts'
import {configuredModuleHost} from './module-host.ts'
import {parseTask} from './architecture.ts'
import {planArchitecture} from './module-graph.ts'
import type {LlmMessage,LlmProvider} from '../../agent/types.ts'
import {digestPlan} from './run.ts'
import {modelSession} from '../model-session.ts'
import {designBrief} from '../design-brief.ts'
import type {JsonIssue} from '../open-design.ts'
import {drawDirectory,drawModules,drawStackModules,drawVerified,type Readback} from './draw.ts'
import {rankExperience,rememberExperience} from './experience.ts'
import type {VerifiedDesign} from './placed.ts'
import {importSources,readConfirmations,readExternalJson,readSystemInput} from './import-sources.ts'
import {withLibrary} from './library-session.ts'
import {validateTable,type TruthTable} from './logic-graph.ts'
import {planLogic} from './logic-plan.ts'
import {compileLogic,headerRequest} from './netlist.ts'
import {researchParts,sourceSummary,type ResearchPlan} from './plan.ts'
import {readEvidence} from './readings.ts'
import {logicRequest,selectPart,staticRequest,type Selection} from './selection.ts'
import {exact,reject,type Gate} from './fact.ts'
import type {SupportMatch,SupportSpec} from './support-library.ts'
import {planSystem} from './system-plan.ts'
import {prepareStackSignals,verifyStackSignalEvidence} from './pcb-stack-signal-evidence.ts'
import {boardRequest,buildPcb,stackBoardRequest} from './pcb-project.ts'
import {finishStackPcb} from './pcb-stack-project.ts'
import type {StackSeed} from './pcb-stack-seed.ts'
import {join} from 'node:path'
import {existsSync,readFileSync} from 'node:fs'
import type {PcbTarget} from './pcb-transfer.ts'
import {withSheetReads,type ReadSample} from './sheet-readback.ts'

const readStages=['import','place','save','reopen','route','pour','export'] as const
type ReadStage=typeof readStages[number]
type ReadStatsV1=ReadSample&{version:1,stage:ReadStage}

type ReadCase={mode:'live'|'simulation',pages:number,scenario:string,outcome:string,row:ReadStatsV1}
function validReadCase(value:unknown):value is ReadCase{
  if(!exact(value,'mode,pages,scenario,outcome,row')||!['simulation','live'].includes(value.mode as string)||
    !Number.isSafeInteger(value.pages)||Number(value.pages)<1||
    ![value.scenario,value.outcome].every(s=>typeof s==='string'&&s.length&&s.trim()===s))return false
  const r=value.row
  return exact(r,'version,stage,sourceReads,pageActivations,netlistExports,sdkInvokes,invalidations,elapsedMs')&&
    r.version===1&&readStages.some(stage=>stage===r.stage)&&
    [r.sourceReads,r.pageActivations,r.netlistExports,r.sdkInvokes,r.invalidations].every(n=>Number.isSafeInteger(n)&&Number(n)>=0)&&
    Number(r.sourceReads)>0&&Number(r.invalidations)<=Number(r.sourceReads)&&
    (value.outcome!=='ok'||r.invalidations===0)&&Number.isFinite(r.elapsedMs)&&Number(r.elapsedMs)>=0
}

/** A stopped run can retain partial measurements. A completed run must account for every stage. */
export function validBoardReadStats(value:unknown,pages:unknown,mode:'live'|'simulation',complete:boolean){
  if(!exact(value,'mode,pages,rows')||value.mode!==mode||value.pages!==pages||
    !Array.isArray(value.rows)||!value.rows.length||complete&&value.rows.length!==readStages.length)return false
  const stages=new Set<ReadStage>()
  for(const row of value.rows){
    const sample={mode,pages,scenario:'board',outcome:complete?'ok':'blocked',row}
    if(!validReadCase(sample)||stages.has(sample.row.stage))return false
    stages.add(sample.row.stage)
  }
  return true
}

/** The caller identifies the controlled comparison and the exact failure point, if any. */
export function compareReadCost(before:unknown,after:unknown){
  if(!validReadCase(before)||!validReadCase(after)||before.mode!==after.mode||before.pages!==after.pages||
    before.scenario!==after.scenario||before.outcome!==after.outcome)return
  const a=before.row,b=after.row
  if(a.stage!==b.stage||a.sourceReads!==b.sourceReads||a.invalidations!==b.invalidations)return
  function delta(key:keyof ReadSample){
    const change=b[key]-a[key]
    return a[key]>0?{change,reductionPct:-change/a[key]*100}:{change}
  }
  return {sdkInvokes:delta('sdkInvokes'),elapsedMs:delta('elapsedMs'),
    pageActivations:delta('pageActivations'),netlistExports:delta('netlistExports')}
}

// Only observe receipts already written by this run. Missing diagnostics never authorize a write.
export function boardReadCost(dir:string,target:PcbTarget,mode:'simulation'|'live'){
  const {binding:{projectId,pages},pcbUuid}=target
  const rows=new Map<ReadStage,ReadStatsV1>(),sessions=new Map<string,string>()
  const has=(name:string)=>existsSync(join(dir,name+'.json'))
  const get=(name:string)=>JSON.parse(readFileSync(join(dir,name+'.json'),'utf8'))
  const labels=['stack-export','stack-route','reopened','saved']
  let incomplete=false
  function stage(label:string):ReadStage{
    if(label==='stack-export')return 'export'
    if(label==='stack-route'){
      if(has('intent-stack-save'))return 'save'
      if(has('intent-stack-pour'))return 'pour'
      return has('stack-placement-reopened')?'route':'reopen'
    }
    if(label==='reopened')return 'reopen'
    if(has('intent-pcb-save'))return 'save'
    return has('pcb-verified')?'place':'import'
  }
  function collect(sample:ReadSample){
    try{
      const label=labels.find(l=>has('open-'+l)&&!has('closed-'+l))
      if(!label)throw Error()
      const opened=get('open-'+label),id=opened.sessionId
      if(opened.projectId!==projectId||opened.pcbUuid!==pcbUuid||typeof id!=='string'||!id.trim()||
        (sessions.has(label)&&sessions.get(label)!==id))throw Error()
      sessions.set(label,id)
      const key=stage(label),row=rows.get(key)
      if(!row)rows.set(key,{version:1,stage:key,...sample})
      else for(const field of Object.keys(sample) as (keyof ReadSample)[])row[field]+=sample[field]
    }catch{incomplete=true}
  }
  function report(){
    try{
      if(incomplete||!rows.size||new Set(sessions.values()).size!==sessions.size)return
      for(const label of labels){
        if(!has('open-'+label)&&!sessions.has(label))continue
        const id=sessions.get(label),opened=get('open-'+label),closed=get('closed-'+label)
        if(!id||opened.sessionId!==id||closed.sessionId!==id||opened.projectId!==projectId||
          opened.pcbUuid!==pcbUuid||closed.projectId!==projectId)return
      }
      return {mode,pages:pages.length,rows:structuredClone([...rows.values()])}
    }catch{return}
  }
  return {capture:<T>(run:()=>T)=>withSheetReads(collect,run),report}
}

type Verified={choice:Selection,design?:Extract<ReturnType<typeof compileLogic>,{ok:true}>['value']}
async function verifyParts(plan:ResearchPlan,read:Parameters<typeof selectPart>[1],netlist:boolean):Promise<Gate<Verified>>{
  const {brief,design}=plan
  return withLibrary<Verified>(async(batch,lookup)=>{
    const selection=await selectPart(plan,read,batch)
    if(!selection.ok)return selection
    const {value:choice,warnings}=selection
    if(!netlist)return {ok:true,value:{choice},warnings}
    const headers=headerRequest(brief)
    if(!headers.ok)return headers
    const specs:SupportSpec[]=headers.value.map(({kind,pitchMm,count})=>({kind,pitchMm,count}))
    specs.push({kind:'bypass',nf:choice.selected.reading.nf,supplyV:choice.reasons.supplyV})
    const support:SupportMatch[]=[]
    for(const spec of specs){
      const item=await lookup(spec)
      if(!item.ok)return item
      support.push(item.value)
    }
    const result=compileLogic({brief,design,choice,support})
    if(!result.ok)return result
    return {ok:true,value:{choice,design:result.value},warnings:[...warnings,...result.warnings]}
  })
}

// Inspect the actual correction turn before transport. Do not retain prompts or candidate text.
export function blindRequest(messages:LlmMessage[]){
  const retry=messages.some(m=>m.role==='assistant')
  const feedback=messages.at(-1)
  const contaminated=retry&&(feedback?.role!=='user'||
    /(?:[A-Z]{2,}[-_ ]?\d{2,}|C\d{4,})/i.test(feedback.content.normalize('NFKC')))
  return {sha256:digestPlan(messages),retry,contaminated}
}

export async function researchCommand([goal,...args]:string[],copy?:StackSeed,host?:ModuleHost){
  const usage=()=>Error('用法: wish agent research "需求" --online [--ref 位号 | --table 仓外真值表] [--cache 仓外目录 [--catalog 授权索引]] [--blind] [--verify | --netlist | --draw 仓外新目录]，或 --online --system 仓外系统条件 (--netlist | --draw 仓外新目录 [--pcb 仓外机械条件])。需显式指定 WISH_PROVIDER。核查时将手册摘录发给所选模型，按需开启嘉立创空白窗口。仅 --draw 创建独立工程并重开核查，加 --pcb 才会导入 PCB 并验证布局。')
  const seen=new Set<string>()
  let architecturePath:string|undefined,systemPath:string|undefined,pcbPath:string|undefined
  let ref:string|undefined,cacheDir:string|undefined,index:string|undefined,output:string|undefined,tablePath:string|undefined
  while(args.length){
    const flag=args.shift()!
    if(seen.has(flag))throw usage()
    seen.add(flag)
    if(['--online','--verify','--netlist','--blind'].includes(flag))continue
    const value=args.shift()
    if(!value?.trim()||value.startsWith('--'))throw usage()
    if(flag==='--ref'&&/^[A-Z]+[1-9]\d*$/.test(value))ref=value
    else if(flag==='--cache')cacheDir=value
    else if(flag==='--catalog')index=value
    else if(flag==='--draw')output=value
    else if(flag==='--table')tablePath=value
    else if(flag==='--architecture')architecturePath=value
    else if(flag==='--system')systemPath=value
    else if(flag==='--pcb')pcbPath=value
    else throw usage()
  }
  const name=process.env.WISH_PROVIDER?.trim().toLowerCase()
  if(!goal?.trim()||goal.startsWith('--')||!seen.has('--online')||!name||name==='auto')throw usage()
  if(architecturePath&&(copy||[...seen].some(k=>!['--architecture','--online','--blind','--netlist','--draw'].includes(k))))throw usage()
  if(index&&!cacheDir)throw usage()
  if(output&&(seen.has('--verify')||seen.has('--netlist')))throw usage()
  const netlist=!!output||seen.has('--netlist'),blind=seen.has('--blind')
  if(tablePath&&(!netlist||!index||ref||seen.has('--verify')))throw usage()
  if(systemPath&&(!netlist||ref||tablePath||cacheDir||seen.has('--verify')))throw usage()
  if(pcbPath&&(!systemPath||!output))throw usage()
  if(copy&&!pcbPath)throw usage()
  const stack=copy&&structuredClone(copy)
  const start=Date.now(),issues:JsonIssue[]=[],verify=seen.has('--verify')||netlist
  const limits=verify&&!systemPath?{calls:20,http:20,tokens:60000}:{calls:4,http:4,tokens:12000}
  let session:ReturnType<typeof modelSession>
  try{session=modelSession(process.env,limits)}
  catch{throw Error('无法使用指定的模型配置')}
  const trace:ReturnType<typeof blindRequest>[]=[]
  const provider:LlmProvider=blind?{id:session.provider.id,complete(messages,tools){
    trace.push(blindRequest(messages))
    return session.provider.complete(messages,tools)
  }}:session.provider
  const report=(status:string,detail:object)=>{
    console.log(JSON.stringify({workflow:'research/v1',status,limits,projectWritten:false,blind,
      ...blind?{isolation:{goalSha256:digestPlan(goal),external:!!(cacheDir||index||tablePath||copy),trace}}:{},
      candidateOrigin:systemPath?'reviewed-system':index?'catalog':'model',...session.report(),
      ms:Date.now()-start,corrections:issues,...detail},null,2))
    if(status==='BLOCKED')process.exitCode=1
  }
  if(architecturePath){
    let task:ReturnType<typeof parseTask>
    try{
      task=parseTask(readExternalJson(architecturePath),goal,readConfirmations(process.env.WISH_CONFIRMED_CLAIMS))
    }catch{task=reject('INPUT_INVALID','/task','operator','核对独立任务和确认文件')}
    if(!task.ok)return report('BLOCKED',{issues:task.issues})
    if(netlist){
      if(output){
        const dir=drawDirectory(output)
        if(!dir.ok)return report('BLOCKED',{issues:dir.issues})
        output=dir.value
      }
      const result=await planModuleDesign(task.value,provider,i=>issues.push(i),host??configuredModuleHost())
      if(!result.ok)return report('BLOCKED',{issues:result.issues})
      const {design,modules,architectureSha256,draftSha256,groups,budget}=result.value
      const detail={architectureSha256,draftSha256,groups,budget,modules,wiring:design.compiled.wiring}
      if(!output)return report('NETLIST_COMPILED',detail)
      const drawing=await drawModules({design,modules,separate:true},output)
      const {projectWritten}=drawing
      if(!drawing.ok)return report('BLOCKED',{...detail,projectWritten,issues:drawing.issues})
      const {saved,reopened}=drawing.value
      return report('SCHEMATIC_VERIFIED',{...detail,projectWritten,schematic:{...saved.summary,
        links:saved.plan.links.length,reopenedErc:reopened.summary.erc,windowsClosed:true}})
    }
    const graph=await planArchitecture(task.value,provider,i=>issues.push(i))
    if(!graph.ok)return report('BLOCKED',{issues:graph.issues})
    const {intentSha256,modules,links,ports,coverage}=graph.value
    return report('ARCHITECTURE_PLANNED',{intentSha256,architectureSha256:digestPlan(graph.value),
      counts:{modules:modules.length,links:links.length,ports:ports.length,claims:coverage.length}})
  }
  if(output){
    const dir=drawDirectory(output)
    if(!dir.ok)return report('BLOCKED',{issues:dir.issues})
    output=dir.value
  }
  async function finish(design:VerifiedDesign,detail:object,remember?:(r:{saved:Readback,reopened:Readback})=>boolean){
    if(!output)return report('NETLIST_COMPILED',{...detail,pending:[],parts:Object.fromEntries(design.library),wiring:design.compiled.wiring})
    const drawing=await drawVerified(goal,design,provider,output)
    const {projectWritten}=drawing
    if(!drawing.ok)return report('BLOCKED',{...detail,projectWritten,issues:drawing.issues})
    const {saved,reopened}=drawing.value
    report('SCHEMATIC_VERIFIED',{...detail,projectWritten,experienceStored:remember?.(drawing.value)??false,
      schematic:{parts:saved.parts.length,pins:saved.parts.reduce((n,p)=>n+p.pins.length,0),nets:saved.nets.length,
        unused:design.compiled.wiring.unused.length,erc:saved.erc,reopenedErc:reopened.erc,windowsClosed:true}})
  }
  const onIssue=(i:JsonIssue)=>issues.push(i)
  if(systemPath){
    let mechanical:ReturnType<typeof boardRequest>|undefined
    if(pcbPath){
      try{
        const raw=readExternalJson(pcbPath)
        mechanical=stack?stackBoardRequest(raw,stack):boardRequest(raw)
      }catch{mechanical=boardRequest(null)}
      if(!mechanical.ok)return report('BLOCKED',{issues:mechanical.issues})
    }
    const input=readSystemInput(systemPath)
    if(!input.ok)return report('BLOCKED',{issues:input.issues})
    const plan=await planSystem({goal,...input.value,...(mechanical?{requirePcb:true as const}:{})},provider,onIssue)
    if(!plan.ok)return report('BLOCKED',{issues:plan.issues})
    const {design,decision,request,modules,power,evidence,allocation}=plan.value
    const detail={electrical:'EXTERNAL_RAIL_ACQUISITION',decision,request,modules,power:power.budget,
      evidence,assignments:allocation.assignments,warnings:plan.warnings}
    if(!output)return finish(design,detail)
    if(mechanical?.ok&&mechanical.value.ports.some(p=>!design.library.has(p.ref)))
      return report('BLOCKED',{...detail,...reject('INPUT_INVALID','/pcb/ports','user','请核对实际排针位号')})
    const signals=stack?prepareStackSignals(stack,plan.value):undefined
    if(signals&&!signals.ok)return report('BLOCKED',{...detail,issues:signals.issues})
    const sheetsRequest={design,modules,separate:true}
    const drawing=stack?await drawStackModules(sheetsRequest,output,stack):await drawModules(sheetsRequest,output)
    const {projectWritten}=drawing
    if(!drawing.ok)return report('BLOCKED',{...detail,projectWritten,issues:drawing.issues})
    const {saved,reopened}=drawing.value
    const verified={...detail,projectWritten,experienceStored:false,
      schematic:{...saved.summary,links:saved.plan.links.length,reopenedErc:reopened.summary.erc,windowsClosed:true}}
    if(!mechanical?.ok)return report('SCHEMATIC_VERIFIED',verified)
    const {binding,receipt,plan:pages,input:sheets}=reopened
    const signalEvidence=signals?.ok?signals.value.evidence:undefined
    if(stack&&signalEvidence){
      const grouped=verifyStackSignalEvidence(stack,sheets.design,signalEvidence,signalEvidence.report.supplyNets)
      if(!grouped.ok)return report('BLOCKED',{...verified,issues:grouped.issues})
    }
    const target={input:sheets,plan:pages,binding,pcbUuid:binding.pcbUuid!,uniqueIds:receipt.uniqueIds,...(stack?{stack}:{})}
    const {rules,ground,...layout}=mechanical.value,pcbDir=join(output,'pcb')
    const meter=stack?boardReadCost(pcbDir,target,'live'):undefined
    const build=()=>buildPcb(target,stack?layout:mechanical.value,pcbDir,undefined,power.budget)
    const pcb=await (meter?meter.capture(build):build())
    if(!pcb.ok)return report('BLOCKED',{...verified,issues:pcb.issues,readStats:meter?.report()})
    const {snapshot,ports,thermal,capacitors}='placement' in pcb.value?pcb.value.placement:pcb.value.placed.placement
    const bottomRefs=snapshot.parts.filter(p=>p.layer===2).map(p=>p.ref)
    const summary={parts:snapshot.parts.length,pads:snapshot.parts.flatMap(p=>p.pads).length,
      top:snapshot.parts.length-bottomRefs.length,bottom:bottomRefs.length,bottomRefs,
      ports,thermal,capacitors:capacitors.length,layers:snapshot.layers.layerCount,windowsClosed:true}
    if(stack&&meter){
      if(!ground||!signalEvidence||!('placement' in pcb.value))return report('BLOCKED',{...verified,readStats:meter.report(),
        ...reject('STACK_PLACEMENT','/pcb/placement','operator','缺少独立布局回执或回流条件')})
      const {supplyNets}=signalEvidence.report
      const placed=pcb.value
      const result=await meter.capture(()=>finishStackPcb(target,placed,{...ground,supplyNets,signalEvidence},pcbDir))
      const readStats=meter.report()
      if(!result.ok)return report('BLOCKED',{...verified,issues:result.issues,readStats})
      const {routed:{drc,ratlines},fabrication}=result.value
      const {lines,vias,stitches,drills,layers,report:{planes,powerPlanes,returns,detours}}=fabrication
      return report('PCB_FABRICATION_FILES_VERIFIED',{...verified,readStats,signalGroups:signalEvidence.report,pcb:{...summary,lines,vias,stitches,drills,drc,ratlines,
        ...(powerPlanes?{powerPlanes:powerPlanes.map(({layer,net,solids,supplyIds})=>({layer,net,solids,anchors:supplyIds.length}))}:{}),
        copperOrder:layers,planes:planes.map(({layer,solids,strokes,signals,excluded})=>({layer,solids,strokes,signals,excluded})),
        transitions:returns.length,farthestReturnMil:Math.max(0,...returns.map(r=>r.distanceMil)),detours:detours.length,
        files:fabrication.files.map(({kind,sha256,bytes})=>({kind,sha256,bytes})),
        current:'UNVERIFIED',physical:'UNVERIFIED',impedance:'UNVERIFIED'}})
    }
    if('route' in pcb.value){
      const {lines,vias,drc,ratlines,route:{loops,exits}}=pcb.value
      const routed={...summary,lines:lines.length,vias:vias.length,drc,ratlines,loops,exits}
      if('fabrication' in pcb.value){
        const {fabrication,ground,current,physical}=pcb.value
        const files=fabrication.files.map(({kind,sha256,bytes})=>({kind,sha256,bytes}))
        return report('PCB_FABRICATION_FILES_VERIFIED',{...verified,pcb:{...routed,current,physical,vias:fabrication.vias,
          stitches:fabrication.stitches,drills:fabrication.drills,ground:ground.report,files}})
      }
      return report('PCB_ROUTING_VERIFIED',{...verified,pcb:routed})
    }
    return report('PCB_PLACEMENT_VERIFIED',{...verified,pcb:summary})
  }
  const brief=designBrief(goal)
  let table:TruthTable|undefined
  if(tablePath){
    let checked:Gate<TruthTable>
    try{checked=validateTable(readExternalJson(tablePath))}
    catch{checked=reject('INPUT_INVALID','/table','user','请提供仓外的真值表 JSON 文件')}
    if(!checked.ok)return report('BLOCKED',{issues:checked.issues})
    table=checked.value
  }
  if(verify){
    const req=table?staticRequest(brief):logicRequest(brief)
    if(!req.ok)return report('BLOCKED',{issues:req.issues})
    const ports=netlist&&headerRequest(brief,table)
    if(ports&&!ports.ok)return report('BLOCKED',{issues:ports.issues})
  }
  const imported=index&&cacheDir?await importSources(index,cacheDir):undefined
  if(imported&&!imported.ok)return report('BLOCKED',{issues:imported.issues})
  if(table){
    if(!imported||!cacheDir)throw usage()
    const plan=await planLogic(brief,table,{queries:imported.value.queries,cacheDir,description:brief.userGoal},provider,onIssue)
    if(!plan.ok)return report('BLOCKED',{issues:plan.issues})
    const {design,graph,choices,candidates}=plan.value
    return finish(design,{electrical:'STATIC_COMBINATIONAL',sourceFetchedAt:imported.value.fetchedAt,
      rowsVerified:table.rows.length,graph,candidates,choices:choices.map(({ref,reasons})=>({ref,reasons})),warnings:plan.warnings})
  }
  const result=await researchParts(goal,provider,{ref,cacheDir,onIssue,catalog:imported?.value.queries})
  if(!result.ok)return report('BLOCKED',{issues:result.issues})
  const plan=rankExperience(result.value,{dir:cacheDir,blind})
  const summary={...sourceSummary(plan),experienceHits:plan.experienceHits,sourceFetchedAt:imported?.value.fetchedAt}
  if(!verify)return report(summary.candidates.some(c=>c.ok)?'SOURCE_FOUND':'BLOCKED',summary)
  const selection=await verifyParts(plan,s=>readEvidence(s,provider,onIssue),netlist)
  if(!selection.ok)return report('BLOCKED',{...summary,issues:selection.issues})
  const {choice,design}=selection.value
  const detail={...summary,electrical:'STATIC_LOGIC',...choice,warnings:selection.warnings}
  if(!design)return report('PART_VERIFIED',detail)
  return finish(design,{...detail,pending:[]},r=>rememberExperience(plan,choice,design,r,{dir:cacheDir,blind}))
}
