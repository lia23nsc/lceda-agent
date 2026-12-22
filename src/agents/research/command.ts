import {modelSession} from '../model-session.ts'
import {designBrief} from '../design-brief.ts'
import type {JsonIssue} from '../open-design.ts'
import {checkLibraryBatch} from './library-session.ts'
import {researchParts,sourceSummary} from './plan.ts'
import {readEvidence} from './readings.ts'
import {logicRequest,selectPart} from './selection.ts'

export async function researchCommand([goal,...args]:string[]){
  const usage=()=>Error('用法: wish agent research "需求" --online [--ref 位号] [--cache 仓外目录] [--verify]，需显式指定 WISH_PROVIDER。--verify 将手册摘录发给所选模型，并按需开启嘉立创空白窗口只读核对。')
  const seen=new Set<string>()
  let ref:string|undefined,cacheDir:string|undefined
  while(args.length){
    const flag=args.shift()!
    if(seen.has(flag))throw usage()
    seen.add(flag)
    if(flag==='--online'||flag==='--verify')continue
    const value=args.shift()
    if(!value?.trim()||value.startsWith('--'))throw usage()
    if(flag==='--ref'&&/^[A-Z]+[1-9]\d*$/.test(value))ref=value
    else if(flag==='--cache')cacheDir=value
    else throw usage()
  }
  const name=process.env.WISH_PROVIDER?.trim().toLowerCase()
  if(!goal?.trim()||goal.startsWith('--')||!seen.has('--online')||!name||name==='auto')throw usage()
  const start=Date.now(),issues:JsonIssue[]=[],verify=seen.has('--verify')
  const limits=verify?{calls:20,http:20,tokens:60000}:{calls:4,http:4,tokens:12000}
  let session:ReturnType<typeof modelSession>
  try{session=modelSession(process.env,limits)}
  catch{throw Error('无法使用指定的模型配置')}
  const report=(status:string,detail:object)=>{
    console.log(JSON.stringify({workflow:'research/v1',status,limits,...session.report(),
      ms:Date.now()-start,corrections:issues,...detail},null,2))
    if(status==='BLOCKED')process.exitCode=1
  }
  if(verify){
    const req=logicRequest(designBrief(goal))
    if(!req.ok)return report('BLOCKED',{issues:req.issues})
  }
  const onIssue=(i:JsonIssue)=>issues.push(i)
  const result=await researchParts(goal,session.provider,{ref,cacheDir,onIssue})
  if(!result.ok)return report('BLOCKED',{issues:result.issues})
  const summary=sourceSummary(result.value)
  if(!verify)return report(summary.candidates.some(c=>c.ok)?'SOURCE_FOUND':'BLOCKED',summary)
  const selection=await selectPart(result.value,s=>readEvidence(s,session.provider,onIssue),checkLibraryBatch)
  if(!selection.ok)return report('BLOCKED',{...summary,issues:selection.issues})
  report('PART_VERIFIED',{...summary,electrical:'STATIC_LOGIC',...selection.value,warnings:selection.warnings})
}
