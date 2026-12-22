import {modelSession} from '../model-session.ts'
import {designBrief} from '../design-brief.ts'
import type {JsonIssue} from '../open-design.ts'
import {rankExperience} from './experience.ts'
import {importSources} from './import-sources.ts'
import {withLibrary} from './library-session.ts'
import {compileLogic,headerRequest} from './netlist.ts'
import {researchParts,sourceSummary,type ResearchPlan} from './plan.ts'
import {readEvidence} from './readings.ts'
import {logicRequest,selectPart,type Selection} from './selection.ts'
import type {Gate} from './fact.ts'
import type {SupportMatch,SupportSpec} from './support-library.ts'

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

export async function researchCommand([goal,...args]:string[]){
  const usage=()=>Error('用法: wish agent research "需求" --online [--ref 位号] [--cache 仓外目录 [--catalog 授权索引]] [--blind] [--verify | --netlist]，需显式指定 WISH_PROVIDER。核查时将手册摘录发给所选模型，按需开启嘉立创空白窗口只读核对。')
  const seen=new Set<string>()
  let ref:string|undefined,cacheDir:string|undefined,index:string|undefined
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
    else throw usage()
  }
  const name=process.env.WISH_PROVIDER?.trim().toLowerCase()
  if(!goal?.trim()||goal.startsWith('--')||!seen.has('--online')||!name||name==='auto')throw usage()
  if(index&&!cacheDir)throw usage()
  const netlist=seen.has('--netlist'),blind=seen.has('--blind')
  const start=Date.now(),issues:JsonIssue[]=[],verify=seen.has('--verify')||netlist
  const limits=verify?{calls:20,http:20,tokens:60000}:{calls:4,http:4,tokens:12000}
  let session:ReturnType<typeof modelSession>
  try{session=modelSession(process.env,limits)}
  catch{throw Error('无法使用指定的模型配置')}
  const report=(status:string,detail:object)=>{
    console.log(JSON.stringify({workflow:'research/v1',status,limits,projectWritten:false,blind,
      candidateOrigin:index?'catalog':'model',...session.report(),
      ms:Date.now()-start,corrections:issues,...detail},null,2))
    if(status==='BLOCKED')process.exitCode=1
  }
  if(verify){
    const brief=designBrief(goal),req=logicRequest(brief)
    if(!req.ok)return report('BLOCKED',{issues:req.issues})
    const ports=netlist&&headerRequest(brief)
    if(ports&&!ports.ok)return report('BLOCKED',{issues:ports.issues})
  }
  const onIssue=(i:JsonIssue)=>issues.push(i)
  const imported=index&&cacheDir?await importSources(index,cacheDir):undefined
  if(imported&&!imported.ok)return report('BLOCKED',{issues:imported.issues})
  const result=await researchParts(goal,session.provider,{ref,cacheDir,onIssue,catalog:imported?.value.queries})
  if(!result.ok)return report('BLOCKED',{issues:result.issues})
  const plan=rankExperience(result.value,{dir:cacheDir,blind})
  const summary={...sourceSummary(plan),experienceHits:plan.experienceHits,sourceFetchedAt:imported?.value.fetchedAt}
  if(!verify)return report(summary.candidates.some(c=>c.ok)?'SOURCE_FOUND':'BLOCKED',summary)
  const selection=await verifyParts(plan,s=>readEvidence(s,session.provider,onIssue),netlist)
  if(!selection.ok)return report('BLOCKED',{...summary,issues:selection.issues})
  const {choice,design}=selection.value
  const detail={...summary,electrical:'STATIC_LOGIC',...choice,warnings:selection.warnings}
  if(!design)return report('PART_VERIFIED',detail)
  report('NETLIST_COMPILED',{...detail,pending:[],parts:Object.fromEntries(design.library),wiring:design.compiled.wiring})
}
