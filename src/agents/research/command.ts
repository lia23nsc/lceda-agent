import {modelSession} from '../model-session.ts'
import type {JsonIssue} from '../open-design.ts'
import {researchParts,sourceSummary} from './plan.ts'

export async function researchCommand([goal,...args]:string[]){
  const usage=()=>Error('用法: wish agent research "需求" --online [--ref 位号] [--cache 仓外目录]，需显式指定 WISH_PROVIDER')
  const seen=new Set<string>()
  let ref:string|undefined,cacheDir:string|undefined
  while(args.length){
    const flag=args.shift()!
    if(seen.has(flag))throw usage()
    seen.add(flag)
    if(flag==='--online')continue
    const value=args.shift()
    if(!value?.trim()||value.startsWith('--'))throw usage()
    if(flag==='--ref'&&/^[A-Z]+[1-9]\d*$/.test(value))ref=value
    else if(flag==='--cache')cacheDir=value
    else throw usage()
  }
  const name=process.env.WISH_PROVIDER?.trim().toLowerCase()
  if(!goal?.trim()||goal.startsWith('--')||!seen.has('--online')||!name||name==='auto')throw usage()
  const start=Date.now(),issues:JsonIssue[]=[]
  let session:ReturnType<typeof modelSession>
  try{session=modelSession(process.env,{calls:4,http:4,tokens:12000})}
  catch{throw Error('无法使用指定的模型配置')}
  const result=await researchParts(goal,session.provider,{ref,cacheDir,online:true,onIssue:i=>issues.push(i)})
  const found=result.ok&&result.value.candidates.some(c=>c.source.ok)
  console.log(JSON.stringify({workflow:'research/v1',status:found?'SOURCE_FOUND':'BLOCKED',
    ...session.report(),ms:Date.now()-start,corrections:issues,
    ...(result.ok?sourceSummary(result.value):{issues:result.issues})},null,2))
  if(!found)process.exitCode=1
}
