import {isDeepStrictEqual} from 'node:util'
import {validModelName} from '../src/agents/model-profiles.ts'
import {exact,reject,type Gate} from '../src/agents/research/fact.ts'
import {digestPlan} from '../src/agents/research/run.ts'
import {validBoardReadStats} from '../src/agents/research/command.ts'

export type CaseResultV1={
  version:1,caseId:string,attemptId:string,kind:'planning'|'board'|'holdout',conditionsSha256:string,implementationSha256:string,
  model:string,mode:'native'|'text',thinking:'provider-default',source:'injected'|'live',calls:number,http:number,usageReports:number,
  promptTokens:number|null,completionTokens:number|null,ms:number,firstPass:boolean,finalPass:boolean,corrections:number,
  manualInterventions:number,stage:string,reason:string|null,artifactsSha256:string|null
}

const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const id=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(v)&&!/^sk-/i.test(v)
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const invalid=(path:string)=>reject('INPUT_INVALID',path,'operator','核对基准版本、计量和核准索引')
const issues=['TRUNCATED','UNEXPECTED_TOOL','INVALID_FINISH','INVALID_JSON','INVALID_DRAFT','HOST_CLARIFICATION']
const reasons=[...issues,'CALL_BUDGET','HTTP_BUDGET','TOKEN_BUDGET','USAGE_MISSING','REFUSED','TIMEOUT','TRANSPORT',
  'INVALID_MODEL','INVALID_RESPONSE','PLAN_MISMATCH','CORRECTIONS_EXHAUSTED','UNEXPECTED_CALL_COUNT','PLAN_INVALID',
  'INPUT_INVALID','UNSUPPORTED','INSUFFICIENT_BASIS','NEED_INPUT','SOURCE_UNVERIFIED','SOURCE_CONFLICT',
  'REPLAY_MISMATCH','IDENTITY_MISMATCH','CLEANUP_PENDING','WRITE_UNCERTAIN']
const known=(v:unknown):v is string=>typeof v==='string'&&(reasons.includes(v)||/^HTTP_[345][0-9]{2}$/.test(v))
const common='workflow,model,mode,thinking,source,calls,http,usageReports,promptTokens,completionTokens,ms'
const researchFields='electrical,decision,request,modules,power,evidence,assignments,warnings,experienceStored,schematic,signalGroups,pcb,ref,pending,candidates,experienceHits,sourceFetchedAt,selected,reasons,parts,wiring'.split(',')
const fabrication='PCB_FABRICATION_FILES_VERIFIED'
const stages=['BLOCKED','SOURCE_FOUND','PART_VERIFIED','NETLIST_COMPILED','SCHEMATIC_VERIFIED','PCB_PLACEMENT_VERIFIED','PCB_ROUTING_VERIFIED',fabrication]

// benchmarkModel stops on the first failure. Host-only mapping never contributes a model pass.
function planningScore(report:Record<string,unknown>){
  const tasks=['mapping','headers','regulator']
  if(!exact(report,common+',benchmark,ok,cases,modelCases,firstPass,finalPass,manualInterventions')||
    report.benchmark!=='planning/v1'||report.modelCases!==2||report.manualInterventions!==0||
    !Array.isArray(report.cases)||!report.cases.length||report.cases.length>tasks.length)return
  let first=0,passed=0,calls=0,http=0,ms=0,corrections=0,reason:string|null=null
  for(const [i,c] of report.cases.entries()){
    if(!record(c)||reason!==null||c.id!==tasks[i]||typeof c.ok!=='boolean'||!count(c.calls)||!count(c.http)||!count(c.ms)||
      !exact(c,'id,ok,calls,http,ms'+('failure' in c?',failure':'')+('lastIssue' in c?',lastIssue':''))||
      (c.lastIssue!==undefined&&(typeof c.lastIssue!=='string'||!issues.includes(c.lastIssue)))||
      (i===0?c.calls!==0||c.http!==0||c.lastIssue!==undefined:c.calls>2||c.http!==c.calls||c.ok&&c.calls===0)||
      c.ok&&(c.lastIssue==='HOST_CLARIFICATION'||(c.lastIssue!==undefined)!==(c.calls>1))||
      (c.ok?c.failure!==undefined:!known(c.failure)))return
    calls+=c.calls;http+=c.http;ms+=c.ms
    corrections+=Math.max(0,c.calls-1)
    if(!c.ok)reason=c.failure==='CORRECTIONS_EXHAUSTED'&&typeof c.lastIssue==='string'?c.lastIssue:c.failure as string
    else if(i>0){passed++;if(c.http===1)first++}
  }
  if((!reason&&report.cases.length!==tasks.length)||report.ok!==(reason===null)||report.firstPass!==first||
    report.finalPass!==passed||report.calls!==calls||report.http!==http||report.ms!==ms)return
  return {stage:'PLANNING',reason,corrections,artifactsSha256:reason?null:digestPlan(report.cases)}
}

// Receipt hashes come from the reviewed index after the existing fabrication checks and independent disk readback.
function boardEvidence(report:Record<string,unknown>,artifacts:unknown,attemptId:string){
  const {pcb,schematic}=report,clean={errors:0,warnings:0}
  if(!exact(artifacts,'attemptId,schematic,placement,routing,reopened,fabrication,filesSha256')||artifacts.attemptId!==attemptId||
    ![artifacts.schematic,artifacts.placement,artifacts.routing,artifacts.reopened,artifacts.fabrication].every(sha)||
    report.projectWritten!==true||!record(schematic)||schematic.windowsClosed!==true||!isDeepStrictEqual(schematic.erc,clean)||
    !isDeepStrictEqual(schematic.reopenedErc,clean)||!record(pcb)||pcb.drc!==true||pcb.ratlines!==0||pcb.windowsClosed!==true||
    !Array.isArray(pcb.files)||pcb.files.length!==3||!pcb.files.every(f=>exact(f,'kind,sha256,bytes')&&sha(f.sha256)&&count(f.bytes)&&f.bytes>0)||
    !isDeepStrictEqual(pcb.files.map(f=>f.kind).sort(),['bom','gerber','pickplace'])||artifacts.filesSha256!==digestPlan(pcb.files))return
  return digestPlan(artifacts)
}

/** Offline only. The caller supplies the approved per-attempt index, prior IDs and a repository-relative
 * manifest of raw SHA-256 values for the executed working files, including dirty files. Runtime paths,
 * session identifiers and copy UUIDs stay in the external index, outside the comparison conditions. */
export function summarizeCase(input:unknown):Gate<CaseResultV1>{
  if(!exact(input,'version,caseId,attemptId,kind,conditions,implementation,report,evidence,usedAttemptIds')||input.version!==1)return invalid('/')
  const {caseId,attemptId,kind,conditions,implementation,report,evidence,usedAttemptIds}=input
  if(!id(caseId)||!id(attemptId)||kind!=='planning'&&kind!=='board'&&kind!=='holdout')return invalid('/caseId')
  if(!Array.isArray(usedAttemptIds)||!usedAttemptIds.every(id))return invalid('/usedAttemptIds')
  if(new Set([...usedAttemptIds,attemptId]).size!==usedAttemptIds.length+1)
    return reject('DUPLICATE_ATTEMPT','/attemptId','operator','每次运行使用独立批次')
  const planning=kind==='planning',limits=planning?{calls:4,http:4}:{calls:4,http:4,tokens:12000}
  if(!exact(conditions,'goal,inputsSha256,materialsSha256,mechanicalSha256,stackSha256,workflow,limits,blind,policySha256,expectedBlock')||
    typeof conditions.goal!=='string'||!conditions.goal.trim()||![conditions.inputsSha256,conditions.materialsSha256,conditions.policySha256].every(sha)||
    ![conditions.mechanicalSha256,conditions.stackSha256].every(v=>kind==='board'?sha(v):v===null||sha(v))||
    conditions.workflow!==(planning?'open-design/v1':'research/v1')||!isDeepStrictEqual(conditions.limits,limits)||
    conditions.blind!==(kind==='holdout')||conditions.expectedBlock!==null&&!known(conditions.expectedBlock))return invalid('/conditions')
  if(!record(implementation)||!sha(implementation['src/agents/model-session.ts'])||
    !sha(implementation[planning?'scripts/benchmark-model.ts':'src/agents/research/command.ts'])||
    kind==='board'&&!sha(implementation['scripts/pcb-stack-system.ts'])||
    !Object.entries(implementation).every(([path,value])=>/^(src|scripts)\/([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.ts$/.test(path)&&sha(value)))return invalid('/implementation')
  if(!record(report)||report.workflow!==conditions.workflow)return invalid('/report')
  const conditionsSha256=digestPlan(conditions),implementationSha256=digestPlan(implementation)
  if(!exact(evidence,'caseId,attemptId,kind,source,conditionsSha256,implementationSha256,reportSha256,sessionCount,manualInterventions,retries,artifacts')||
    evidence.caseId!==caseId||evidence.attemptId!==attemptId||evidence.kind!==kind||evidence.source!==report.source||
    evidence.conditionsSha256!==conditionsSha256||evidence.implementationSha256!==implementationSha256||evidence.reportSha256!==digestPlan(report)||
    evidence.sessionCount!==1||!count(evidence.manualInterventions)||!count(evidence.retries))
    return reject('REPLAY_MISMATCH','/evidence','operator','核对同批会话、输入、执行文件和报告来源')

  const {model,mode,thinking,source,calls,http,usageReports,promptTokens,completionTokens,ms}=report
  const name=typeof model==='string'&&/^(?:compatible|qwen|deepseek):(.+)@[0-9a-f]{64}$/.exec(model)?.[1]
  if(typeof model!=='string'||!name||name.endsWith(':text-tools')!==(mode==='text')||name.includes('://')||/^sk-/i.test(name)||
    !validModelName(name.replace(/:text-tools$/,''))||mode!=='text'&&mode!=='native'||thinking!=='provider-default'||source!=='live'&&source!=='injected')return invalid('/report/model')
  if(!count(calls)||!count(http)||!count(ms)||!count(usageReports)||usageReports>http||http<calls||http>calls*(mode==='text'?2:1)||
    (usageReports===http?(!count(promptTokens)||!count(completionTokens)||http===0&&(promptTokens!==0||completionTokens!==0)):
      promptTokens!==null||completionTokens!==null))return invalid('/report/usageReports')
  if(kind==='holdout'&&(report.experienceHits!==undefined&&report.experienceHits!==0||report.experienceStored===true||
    report.candidateOrigin==='catalog'||report.sourceFetchedAt!==undefined))
    return reject('HOLDOUT_CONTAMINATED','/report','operator','盲测不得使用历史经验或预选目录')
  if(kind==='holdout'){
    const audit=report.isolation
    const contaminated=()=>reject('HOLDOUT_CONTAMINATED','/report/isolation','operator','核对题目、外部数据及纠错消息')
    // Historical zero-call rejections have no messages and can never earn a pass.
    if((calls||report.status!=='BLOCKED'||audit!==undefined)){
      if(!exact(audit,'goalSha256,external,trace')||audit.goalSha256!==digestPlan(conditions.goal)||audit.external!==false||
        !Array.isArray(audit.trace)||audit.trace.length!==calls||http!==calls||
        audit.trace.some((t,i)=>!exact(t,'sha256,retry,contaminated')||!sha(t.sha256)||typeof t.retry!=='boolean'||
          i===0&&t.retry||t.contaminated!==false))return contaminated()
      if(!Array.isArray(report.corrections)||audit.trace.filter(t=>t.retry).length!==report.corrections.length)return contaminated()
    }
    if(report.status!=='BLOCKED'&&(!calls||report.candidateOrigin!=='model'||report.experienceHits!==0))return contaminated()
  }
  const {manualInterventions,retries,artifacts}=evidence
  let stage:string,reason:string|null=null,corrections=0,artifactsSha256:string|null=null
  if(planning){
    const score=planningScore(report)
    if(!score||artifacts!==null)return invalid('/report/cases')
    ;({stage,reason,corrections,artifactsSha256}=score)
  }else{
    const fields=researchFields.filter(field=>Object.hasOwn(report,field))
    if(kind==='holdout'&&'isolation' in report)fields.push('isolation')
    const multilayer=record(report.pcb)&&(Number(report.pcb.layers)>2||'copperOrder' in report.pcb||'signalGroups' in report)
    if('readStats' in report||report.status===fabrication&&multilayer){
      if(kind!=='board'||report.status!==fabrication&&report.status!=='BLOCKED'||!record(report.schematic)||
        !validBoardReadStats(report.readStats,report.schematic.pages,source==='live'?'live':'simulation',report.status===fabrication))
        return invalid('/report/readStats')
      fields.push('readStats')
    }
    if(report.status==='BLOCKED'&&'issues' in report)fields.push('issues')
    if(!exact(report,[common,'status,limits,projectWritten,blind,candidateOrigin,corrections',...fields].join(','))||
      typeof report.status!=='string'||!stages.includes(report.status)||report.blind!==conditions.blind||
      !isDeepStrictEqual(report.limits,limits)||typeof report.projectWritten!=='boolean'||
      report.candidateOrigin!=='reviewed-system'&&(kind==='board'||report.candidateOrigin!=='model')||
      !Array.isArray(report.corrections)||!report.corrections.every(v=>issues.includes(v))||report.corrections.length>calls)return invalid('/report/status')
    stage=report.status
    corrections=report.corrections.length+http-calls
    if(stage===fabrication){
      const digest=boardEvidence(report,artifacts,attemptId)
      if(!digest)return reject('SOURCE_UNVERIFIED','/evidence/artifacts','operator','核对本批保存、重开、制造与独立读盘证据')
      artifactsSha256=digest
    }else{
      if(artifacts!==null)return invalid('/evidence/artifacts')
      reason='INCOMPLETE'
      if(stage==='BLOCKED'){
        const code=Array.isArray(report.issues)&&report.issues[0]?.code
        reason=known(code)?code:'BLOCKED'
        if(reason==='PLAN_INVALID'&&report.corrections.at(-1)==='TRUNCATED')reason='TRUNCATED'
      }
    }
  }
  if(calls>limits.calls)reason='CALL_BUDGET'
  else if(http>limits.http)reason='HTTP_BUDGET'
  else if(!planning&&Number(promptTokens)+Number(completionTokens)>12000)reason='TOKEN_BUDGET'
  else if(!reason&&usageReports<http)reason='USAGE_MISSING'
  else if(!reason&&!calls)reason='NO_MODEL'
  if(conditions.expectedBlock!==null){
    if(reason===conditions.expectedBlock)stage='EXPECTED_BLOCK'
    else reason??='EXPECTED_BLOCK_MISSED'
  }
  const finalPass=reason===null,firstPass=finalPass&&!corrections&&!manualInterventions&&!retries
  return {ok:true,value:{version:1,caseId,attemptId,kind,conditionsSha256,implementationSha256,model,mode,thinking,source,calls,http,
    usageReports,promptTokens:promptTokens as number|null,completionTokens:completionTokens as number|null,ms,firstPass,finalPass,
    corrections,manualInterventions,stage,reason,artifactsSha256},warnings:[]}
}

/** Revalidate the two independent runs before grouping their results. Failed runs stay in the comparison. */
export function compareModelCases(a:unknown,b:unknown):Gate<{left:CaseResultV1,right:CaseResultV1}>{
  const first=summarizeCase(a),second=summarizeCase(b)
  if(!first.ok)return first
  if(!second.ok)return second
  const left=first.value,right=second.value
  if(left.attemptId===right.attemptId)return reject('DUPLICATE_ATTEMPT','/attemptId','operator','每个模型需独立批次')
  for(const key of ['kind','caseId','conditionsSha256','implementationSha256','source','mode','thinking'] as const){
    if(left[key]!==right[key])return reject('REPLAY_MISMATCH','/comparison/'+key,'operator','对照条件不同，请分列成绩')
  }
  const leftAt=left.model.lastIndexOf('@'),rightAt=right.model.lastIndexOf('@')
  if(left.model.slice(leftAt)!==right.model.slice(rightAt))return invalid('/comparison/endpoint')
  const leftModel=left.model.slice(0,leftAt),rightModel=right.model.slice(0,rightAt)
  if(left.kind==='holdout'||left.mode!=='native'||leftModel===rightModel||leftModel.split(':')[0]!==rightModel.split(':')[0])
    return invalid('/comparison/model')
  return {ok:true,value:{left,right},warnings:[]}
}
