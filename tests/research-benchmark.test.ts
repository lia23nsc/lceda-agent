import {blindRequest} from '../src/agents/research/command.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {benchmarkModel} from '../scripts/benchmark-model.ts'
import {compareModelCases,summarizeCase} from '../scripts/benchmark-research.ts'
import {modelSession} from '../src/agents/model-session.ts'
import {digestPlan} from '../src/agents/research/run.ts'

const env={WISH_PROVIDER:'compatible',WISH_MODEL:'fixture',WISH_OPENAI_KEY:'test',WISH_OPENAI_BASE_URL:'https://example.invalid/private'}
const plan={title:'直通板',modules:['直通'],questions:[],parts:['J1','J2'].map(ref=>({ref,query:'HDR-M-2.54_1x2',purpose:'直插排针'}))}
const pending={title:'稳压',modules:[],parts:[],questions:['输入和输出电压是多少？最大电流？']}
function planning(usage:unknown=null){
  let n=0
  return benchmarkModel(env,async()=>Response.json({usage,choices:[{finish_reason:'stop',message:{content:JSON.stringify(++n===1?plan:pending)}}]}))
}

test('规划答案都正确但缺少两次用量，不能计作模型成功',async()=>{
  const report=await planning()
  assert.deepEqual([report.calls,report.http,report.usageReports,report.promptTokens],[2,2,0,null])
  assert.equal(report.ok,true)
  const score=result(freeze(report,'planning'))
  assert.deepEqual([score.firstPass,score.finalPass,score.reason,score.promptTokens,score.completionTokens],
    [false,false,'USAGE_MISSING',null,null])
})

const limits={calls:4,http:4,tokens:12000},usage={prompt_tokens:10,completion_tokens:5}
const files=['gerber','bom','pickplace'].map(kind=>({kind,bytes:30,sha256:digestPlan(kind)}))
const erc={errors:0,warnings:0}
const board={workflow:'research/v1',status:'PCB_FABRICATION_FILES_VERIFIED',limits,projectWritten:true,blind:false,
  candidateOrigin:'reviewed-system',...modelSession(env,limits,async()=>{throw Error('unexpected')}).report(),
  calls:1,http:1,usageReports:1,promptTokens:10,completionTokens:5,ms:42,corrections:[],
  schematic:{erc,reopenedErc:erc,windowsClosed:true},pcb:{drc:true,ratlines:0,windowsClosed:true,files}}

function freeze(report:Record<string,unknown>,kind='board',expectedBlock:string|null=null){
  const planning=kind==='planning',identity={caseId:'case-1',attemptId:'attempt-1',kind}
  const conditions={goal:'原始需求',inputsSha256:digestPlan('条件'),materialsSha256:digestPlan('资料版本'),
    mechanicalSha256:planning?null:digestPlan('机械'),stackSha256:planning?null:digestPlan([1,15,16,2]),
    workflow:report.workflow,limits:planning?{calls:4,http:4}:limits,blind:kind==='holdout',policySha256:digestPlan('策略'),expectedBlock}
  const implementation={'src/agents/model-session.ts':digestPlan('session'),
    [planning?'scripts/benchmark-model.ts':'src/agents/research/command.ts']:digestPlan('entry'),
    ...kind==='board'?{'scripts/pcb-stack-system.ts':digestPlan('stack')}:{} }
  const artifacts=report.status===board.status?{attemptId:identity.attemptId,schematic:digestPlan('sch'),placement:digestPlan('place'),
    routing:digestPlan('route'),reopened:digestPlan('reopen'),fabrication:digestPlan('fab'),filesSha256:digestPlan(files)}:null
  const evidence={...identity,source:report.source,conditionsSha256:digestPlan(conditions),implementationSha256:digestPlan(implementation),
    reportSha256:digestPlan(report),sessionCount:1,manualInterventions:0,retries:0,artifacts}
  return {version:1,...identity,conditions,implementation,report,evidence,usedAttemptIds:[] as string[]}
}
function result(input:unknown){
  const gate=summarizeCase(input)
  assert(gate.ok,JSON.stringify(gate))
  return gate.value
}

test('核准索引绑定输入、实现、来源和批次，重算稳定，拒绝重复批次和重置会话',()=>{
  const input=freeze(board),score=result(input)
  assert(score.firstPass&&score.finalPass)
  assert.deepEqual(result(structuredClone(input)),score)
  for(const patch of [{source:'live'},{caseId:'other'},{attemptId:'other'},{kind:'planning'},{sessionCount:2}])
    assert(!summarizeCase({...input,evidence:{...input.evidence,...patch}}).ok)
  for(const patch of [{version:2},{extra:0},{usedAttemptIds:['attempt-1']},{usedAttemptIds:['old','old']},
    {report:{...board,ms:43}},{implementation:{...input.implementation,'src/agents/model-session.ts':digestPlan('dirty')}}])
    assert(!summarizeCase({...input,...patch}).ok)
  for(const patch of [{goal:'原始需求 '},{materialsSha256:digestPlan('v2')},{inputsSha256:digestPlan('其他条件')},
    {stackSha256:digestPlan([1,16,15,2])},{mechanicalSha256:digestPlan('扩大')},{policySha256:digestPlan('盲测')}]){
    const conditions={...input.conditions,...patch}
    assert(!summarizeCase({...input,conditions}).ok)
    assert.notEqual(result({...input,conditions,evidence:{...input.evidence,conditionsSha256:digestPlan(conditions)}}).conditionsSha256,score.conditionsSha256)
  }
  const next=freeze(board)
  next.implementation['src/agents/model-session.ts']=digestPlan('dirty')
  next.evidence.implementationSha256=digestPlan(next.implementation)
  assert.notEqual(result(next).implementationSha256,score.implementationSha256)
})

test('规划只计两项模型题，不能利用零请求、伪造分项、部分答对或漏题提高通过率',async()=>{
  const report=await planning(usage),score=result(freeze(report,'planning'))
  assert.deepEqual([score.kind,score.stage,score.firstPass,score.finalPass,score.calls,score.reason],['planning','PLANNING',true,true,2,null])
  assert(score.artifactsSha256)
  for(const patch of [{modelCases:3},{firstPass:3},{finalPass:3},{calls:3,http:3},{cases:report.cases.slice(0,2)},
    {cases:[report.cases[0],{...report.cases[1],lastIssue:'TRUNCATED'},report.cases[2]]},
    {cases:[report.cases[0],report.cases[1],report.cases[1]]}])
    assert(!summarizeCase(freeze({...report,...patch},'planning')).ok)
  const corrected=await benchmarkModel(env,async()=>Response.json({usage,choices:[{finish_reason:'length',message:{content:'secret text'}}]}))
  const failed=result(freeze(corrected,'planning'))
  assert.deepEqual([failed.firstPass,failed.finalPass,failed.reason,failed.artifactsSha256],[false,false,'TRUNCATED',null])
})

test('text 内部 HTTP 纠正、模型重试及人工恢复均不得冒充首次成功',async()=>{
  let n=0
  const session=modelSession({...env,WISH_TOOL_MODE:'text'},limits,async()=>Response.json({usage,
    choices:[{finish_reason:'stop',message:{content:++n===1?'bad':JSON.stringify({final:'done'})}}]}))
  await session.provider.complete([],[{name:'test',title:'test',description:'test',implemented:true,idempotent:true,
    inputSchema:{type:'object'},async handler(){throw Error('unexpected')}}])
  const text=result(freeze({...board,...session.report()}))
  assert.deepEqual([text.calls,text.http,text.corrections,text.firstPass,text.finalPass],[1,2,1,false,true])
  for(const patch of [{manualInterventions:1},{retries:1}]){
    const input=freeze(board)
    Object.assign(input.evidence,patch)
    const score=result(input)
    assert(!score.firstPass&&score.finalPass)
  }
  const corrected=result(freeze({...board,calls:2,http:2,usageReports:2,corrections:['INVALID_DRAFT']}))
  assert(!corrected.firstPass&&corrected.finalPass&&corrected.corrections===1)
})

test('整板报告支持实机读图统计，拒绝重复阶段、模拟冒充实机或损坏的读回',()=>{
  const rows=['import','place','save','reopen','route','pour','export'].map(stage=>({version:1,stage,
    sourceReads:1,pageActivations:4,sdkInvokes:9,netlistExports:2,invalidations:0,elapsedMs:21.5}))
  const readStats={mode:'live',pages:4,rows}
  const report={...board,source:'live',schematic:{...board.schematic,pages:4},readStats}
  assert(result(freeze(report)).firstPass)
  const {readStats:removed,...withoutStats}=report
  assert(result(freeze({...withoutStats,pcb:{...board.pcb,layers:2}})).firstPass)
  for(const layers of [4,6,8]){
    const multi={...withoutStats,pcb:{...board.pcb,layers}}
    assert(!summarizeCase(freeze(multi)).ok,'多层板缺失整段读图统计')
    assert(result(freeze({...multi,readStats:removed})).firstPass)
  }
  const partial={...report,status:'BLOCKED',issues:[{code:'IDENTITY_MISMATCH'}],
    readStats:{...readStats,rows:[{...rows[0],invalidations:1}]}}
  const failed=result(freeze(partial))
  assert.equal(failed.reason,'IDENTITY_MISMATCH')
  assert(!failed.finalPass && !failed.firstPass && failed.artifactsSha256===null)
  for(const change of [{mode:'simulation'},{pages:0},{pages:3},{rows:[]},{rows:rows.slice(0,-1)},
    {rows:[...rows,rows[0]]},{rows:[rows[1],...rows.slice(1)]},
    ...[{stage:'stale'},{invalidations:1},{sdkInvokes:-1},{elapsedMs:NaN},{privatePath:'sensitive'}]
      .map(p=>({rows:[{...rows[0],...p},...rows.slice(1)]}))]){
    assert(!summarizeCase(freeze({...report,readStats:{...readStats,...change}})).ok)
  }
})

test('仅同批完整制造证据可通过，更新公开摘要也不能遮盖错误数据',()=>{
  const input=freeze(board)
  for(const patch of [null,{...input.evidence.artifacts,attemptId:'old'},{...input.evidence.artifacts,routing:null}])
    assert(!summarizeCase({...input,evidence:{...input.evidence,artifacts:patch}}).ok)
  for(const patch of [{drc:false},{ratlines:1},{windowsClosed:false},{files:files.slice(1)},
    {files:[files[0],files[0],files[2]]},{files:[...files.slice(0,2),{...files[2],bytes:0}]}]){
    const pcb={...board.pcb,...patch},bad=freeze({...board,pcb})
    bad.evidence.artifacts!.filesSha256=digestPlan(pcb.files)
    assert(!summarizeCase(bad).ok)
  }
  assert(!summarizeCase(freeze({...board,schematic:{...board.schematic,reopenedErc:{errors:0,warnings:1}}})).ok)
  assert(!summarizeCase(freeze({...board,pcb:{...board.pcb,files:[...files.slice(1),files[0]]}})).ok)
})

test('共享预算边界和缺报用量，不能靠改上限、零次请求或伪报零 Token 通过',()=>{
  const text=modelSession({...env,WISH_TOOL_MODE:'text'},limits,async()=>{throw Error('unexpected')}).report().model
  assert(result(freeze({...board,promptTokens:11995})).firstPass)
  for(const [reason,patch] of [
    ['TOKEN_BUDGET',{promptTokens:11996}],['CALL_BUDGET',{calls:5,http:5,usageReports:5}],
    ['HTTP_BUDGET',{model:text,mode:'text',calls:3,http:5,usageReports:5}],
    ['USAGE_MISSING',{usageReports:0,promptTokens:null,completionTokens:null}],
    ['NO_MODEL',{calls:0,http:0,usageReports:0,promptTokens:0,completionTokens:0}],
  ] as const){
    const score=result(freeze({...board,...patch}))
    assert.deepEqual([score.firstPass,score.finalPass,score.reason],[false,false,reason])
  }
  for(const patch of [{usageReports:0,promptTokens:0,completionTokens:0},{usageReports:2},{calls:-1},{http:0},
    {manualInterventions:2},{issues:[{code:'TIMEOUT'}]},{response:'private body'},{ok:false},
    {promptTokens:1.2},{completionTokens:NaN},{ms:Infinity},{limits:{...limits,tokens:12001}},{source:'auto'},
    {mode:'text'},{mode:'auto'},{thinking:'high'},{workflow:'research/v2'},{candidateOrigin:'catalog'},
    {model:'compatible:https://example.invalid/private@'+digestPlan('endpoint')},{model:'compatible:sk-test@'+digestPlan('endpoint')}]){
    const gate=summarizeCase(freeze({...board,...patch}))
    assert(!gate.ok)
    assert.doesNotMatch(JSON.stringify(gate),/example.invalid|private|sk-test/)
  }
})

test('阻塞分类与预期拦截单列，陌生题不得与整板混计，结果不回显外部消息',async()=>{
  for(const [code,transport] of [
    ['HTTP_429',async()=>new Response('private body',{status:429})],
    ['TIMEOUT',async()=>{throw new DOMException('private body','TimeoutError')}],
    ['REFUSED',async()=>Response.json({choices:[{message:{refusal:'private body'}}]})],
  ] as const){
    const report=await benchmarkModel(env,transport),score=result(freeze(report,'planning'))
    assert.deepEqual([score.reason,score.finalPass,score.promptTokens],[code,false,null])
    assert.doesNotMatch(JSON.stringify(score),/private|example.invalid|原始需求/)
  }
  const {schematic,pcb,...base}=board
  const blocked={...base,status:'BLOCKED',blind:true,projectWritten:false,calls:0,http:0,usageReports:0,promptTokens:0,completionTokens:0,
    issues:[{code:'INPUT_INVALID',path:'/conditions',level:'block',remedy:'user',message:'private body',evidenceIds:[]}]}
  const score=result(freeze(blocked,'holdout','INPUT_INVALID'))
  assert.deepEqual([score.stage,score.kind,score.reason,score.finalPass,score.artifactsSha256],['EXPECTED_BLOCK','holdout','INPUT_INVALID',false,null])
  assert.doesNotMatch(JSON.stringify(score),/private|example.invalid|原始需求/)
  assert(!summarizeCase(freeze(blocked,'board')).ok)
  assert.equal(result(freeze({...base,status:'SCHEMATIC_VERIFIED',schematic})).reason,'INCOMPLETE')
  assert.equal(result(freeze(board,'board','UNSUPPORTED')).reason,'EXPECTED_BLOCK_MISSED')
})

test('同题的两份有效报告若端点不同，不能计作同端点跨模型对照',()=>{
  const a=freeze({...board,model:'qwen:deepseek-v4.1-flash@'+digestPlan('A')})
  const b=freeze({...board,model:'qwen:qwen-plus@'+digestPlan('B')})
  b.attemptId=b.evidence.attemptId=b.evidence.artifacts!.attemptId='attempt-2'
  const left=result(a),right=result(b)
  assert(left.finalPass&&right.finalPass)
  assert.equal(left.conditionsSha256,right.conditionsSha256)
  assert.equal(left.implementationSha256,right.implementationSha256)
  assert.notEqual(left.model.split('@')[1],right.model.split('@')[1])
  assert(!compareModelCases(a,b).ok)
})

function comparisonCase(model:string,attemptId:string,patch:Record<string,unknown>={}){
  const input=freeze({...board,model,...patch})
  input.attemptId=input.evidence.attemptId=attemptId
  if(input.evidence.artifacts)input.evidence.artifacts.attemptId=attemptId
  return input
}

test('模型名中允许带 @ 版本号，只有末尾的摘要标识端点',()=>{
  const a=comparisonCase('qwen:deepseek@v1@'+digestPlan('A'),'left')
  const b=comparisonCase('qwen:qwen-plus@v1@'+digestPlan('B'),'right')
  assert(result(a).finalPass&&result(b).finalPass)
  const different=compareModelCases(a,b)
  assert(!different.ok&&different.issues[0]?.path==='/comparison/endpoint')
  assert(compareModelCases(a,comparisonCase('qwen:qwen-plus@v2@'+digestPlan('A'),'right')).ok)
})

test('同题保留受阻组实际请求数与原因，批次、输入、实现、预算及工具模式变化均拒绝',()=>{
  const endpoint='@'+digestPlan('A'),model='qwen:qwen-plus'+endpoint
  const a=comparisonCase('qwen:deepseek-v4.1-flash'+endpoint,'left')
  const b=comparisonCase(model,'right',{calls:2,http:2,usageReports:1,promptTokens:null,completionTokens:null})
  const pair=compareModelCases(a,b)
  assert(pair.ok&&pair.value.left.firstPass)
  const {reason,calls,http,finalPass}=pair.value.right
  assert.deepEqual([reason,calls,http,finalPass],['USAGE_MISSING',2,2,false])
  const changed=comparisonCase(model,'right'),dirty=comparisonCase(model,'right')
  changed.conditions.goal+=' extra'
  changed.evidence.conditionsSha256=digestPlan(changed.conditions)
  dirty.implementation['src/agents/model-session.ts']=digestPlan('changed')
  dirty.evidence.implementationSha256=digestPlan(dirty.implementation)
  for(const other of [changed,dirty,comparisonCase(model,'left'),comparisonCase(a.report.model as string,'right'),
    comparisonCase('qwen:qwen-plus:text-tools'+endpoint,'right',{mode:'text'}),comparisonCase(model,'right',{source:'live'})]){
    assert(result(other).finalPass)
    assert(!compareModelCases(a,other).ok)
  }
  assert(!compareModelCases(a,comparisonCase(model,'right',{limits:{...limits,calls:5}})).ok)
})

test('仅改名的既有板不能当作独立盲测',()=>{
  const replay=freeze({...board,blind:true},'holdout')
  const checked=summarizeCase(replay)
  assert(!checked.ok,'缺少冻结题目和执行隔离证明的历史板得到盲测成绩')
})

test('历史命中不得算独立盲测',()=>{
  const known=freeze({...board,blind:true,candidateOrigin:'model',experienceHits:1},'holdout')
  assert(!summarizeCase(known).ok)
})

test('有纠错时须核对实际消息，不能只凭盲测标记放行',()=>{
  const input=freeze({...board,blind:true,candidateOrigin:'model',experienceHits:0,
    calls:2,http:2,usageReports:2,corrections:['INVALID_DRAFT']},'holdout')
  assert(!summarizeCase(input).ok)
})

test('同格式纠错只允许模型自行提出候选，外部给出料号则作废',()=>{
  const initial=[{role:'system' as const,content:'选择器件'},{role:'user' as const,content:'原始需求'}]
  const attempt=(feedback:string)=>{
    const trace=[blindRequest(initial),blindRequest([...initial,{role:'assistant',content:'TST62871'},{role:'user',content:feedback}])]
    const {pcb,schematic,...base}=board
    return summarizeCase(freeze({...base,status:'BLOCKED',projectWritten:false,blind:true,candidateOrigin:'model',
      calls:2,http:2,usageReports:2,corrections:['INVALID_DRAFT'],issues:[{code:'PLAN_INVALID'}],
      isolation:{goalSha256:digestPlan('原始需求'),external:false,trace}},'holdout'))
  }
  const clean=attempt('请检查封装')
  assert(clean.ok&&!clean.value.finalPass)
  assert.doesNotMatch(JSON.stringify(clean),/TST62871/)
  const checked=attempt('请改用 TST62871')
  assert.equal(!checked.ok&&checked.issues[0].code,'HOLDOUT_CONTAMINATED')
})
