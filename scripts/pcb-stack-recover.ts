import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {exact,reject,type Gate} from '../src/agents/research/fact.ts'
import {readExternalJson} from '../src/agents/research/import-sources.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import {loadStackInterruption,recoverStackPours} from '../src/agents/research/pcb-stack-project.ts'
import {classifyRetention,inspectRetention,type RetentionSnapshot} from '../src/agents/research/pcb-stack-retention.ts'
import type {StackReturnReport} from '../src/agents/research/pcb-stack-return.ts'
import {receipts} from '../src/agents/research/project-window.ts'
import {loadStackCopy} from './pcb-stack-receipts.ts'

const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
const files=['intent-stack-route','pcb-pass','stack-routed','stack-poured','stack-finish-stopped']

export function verifyReplayProof(dir:string,proof:unknown,report:Extract<Gate<StackReturnReport>,{ok:true}>){
  // The offline proof covers the full verification result, including fabrication warnings.
  assert(report.ok===true&&Array.isArray(report.warnings))
  assert(proof&&typeof proof==='object'&&'mode' in proof&&proof.mode==='offline'&&'inputs' in proof)
  const inputs=Object.fromEntries(files.map(name=>[name,sha(readFileSync(join(dir,name+'.json')))]))
  assert.deepEqual(inputs,proof.inputs)
  const digest=sha(JSON.stringify(report))
  assert('report' in proof&&proof.report===digest)
  return {inputs,report:digest}
}

type Inspection=Gate<'RETAINED'|'POUR_ONLY'>

const inspectionFiles=['source','before','open','sample','live','closed','pass'].map(key=>'inspect-'+key)

/** Recompute the permitted action from the observation, never from the pass flag alone. */
export function verifyInspection(records:Record<string,unknown>,prior:RetentionSnapshot,seen:Set<string>,
  verified:ReturnType<typeof verifyReplayProof>){
  assert(exact(records,inspectionFiles.join(',')))
  const {target,binding}=prior,{projectId,pcbUuid}=target
  assert.deepEqual(records['inspect-source'],{verified,target,binding})
  const open=records['inspect-open'],before=records['inspect-before'],closed=records['inspect-closed']
  assert(exact(open,'sessionId,projectId,pcbUuid'))
  const {sessionId}=open
  assert(typeof sessionId==='string'&&sessionId.trim()===sessionId&&sessionId&&!seen.has(sessionId))
  assert.deepEqual(open,{sessionId,projectId,pcbUuid})
  const peers=(rows:unknown)=>{
    assert(Array.isArray(rows))
    const peers=new Map<string,string>()
    for(const row of rows){
      assert(Array.isArray(row)&&row.length===2)
      const [id,status]=row
      assert(typeof id==='string'&&id.trim()===id&&id&&id!==sessionId&&!seen.has(id)&&!peers.has(id))
      assert(typeof status==='string'&&status.trim()&&status!=='closed')
      peers.set(id,status)
    }
    return peers
  }
  assert.deepEqual(peers(before),peers(closed))
  const sample=records['inspect-sample'],live=records['inspect-live']
  assert(exact(sample,'data,physical')&&exact(sample.physical,'phys,stack'))
  assert(exact(live,'plan,placed,options,binding,target,reading,data,ids'))
  assert.deepEqual(live.reading,{projectId,pcbUuid,sessionId,...sample.physical})
  assert.deepEqual(live.data,sample.data)
  const result=classifyRetention(prior,live as RetentionSnapshot);assert(result.ok)
  const classification=result.value
  assert.deepEqual(records['inspect-pass'],{classification,closed:true,verified})
  return {classification,sessionId}
}

function readInspection(audit:string){
  const dir=resolve(audit)
  assert(drawDirectory(join(dir,'resume')).ok&&realpathSync(dir)===dir)
  assert.deepEqual(readdirSync(dir).sort(),inspectionFiles.map(k=>k+'.json').sort())
  return Object.fromEntries(inspectionFiles.map(key=>{
    const path=join(dir,key+'.json'),stat=lstatSync(path)
    assert(stat.isFile()&&stat.nlink===1&&stat.size<=16*1024*1024&&realpathSync(path)===path)
    const raw=readFileSync(path,'utf8'),value:unknown=JSON.parse(raw)
    assert.equal(raw,JSON.stringify(value,null,2))
    return [key,value]
  }))
}

export async function resumeStackCopy(origin:Parameters<typeof loadStackCopy>,pcb:string,audit:string,
  offline?:LibrarySession):Promise<Inspection>{
  let stage='/stack/resume/audit'
  try{
    const records=readInspection(audit)
    stage='/stack/resume/replay'
    const replay=loadStackInterruption(pcb,loadStackCopy(...origin));if(!replay.ok)return replay
    const {target,snapshot,seen,report}=replay.value
    const proof=readExternalJson(resolve(pcb,'../../agent-21a-verified.json'))
    const verified=verifyReplayProof(pcb,proof,report)
    stage='/stack/resume/inspection'
    const inspection=verifyInspection(records,snapshot,seen,verified)
    const result=await recoverStackPours(target,snapshot.placed,snapshot.options,pcb,offline,inspection)
    if(!result.ok)return result
    return {ok:true,value:inspection.classification,warnings:result.warnings}
  }catch{return reject('REPLAY_MISMATCH',stage,'operator','核对独立副本、检查会话和现场回执，禁止重放')}
}

export async function inspectStackCopy(origin:Parameters<typeof loadStackCopy>,pcb:string,audit:string,
  offline?:LibrarySession):Promise<Inspection>{
  const dir=drawDirectory(audit);if(!dir.ok)return dir
  try{mkdirSync(dir.value,{mode:0o700})}catch{return reject('INPUT_INVALID','/stack/inspect/audit','operator','审计目录不可用')}
  const record=receipts(dir.value)
  let stage='/stack/inspect/copy',opened:boolean|'unknown'=false,closed=false
  function stop(failure:Gate<never>){
    if(!failure.ok)record('inspect-stopped',{opened,closed,issues:failure.issues.map(({code,path})=>({code,path}))})
    return failure
  }
  try{
    const seed=loadStackCopy(...origin)
    stage='/stack/inspect/replay'
    const replay=loadStackInterruption(pcb,seed);if(!replay.ok)return stop(replay)
    const {target,snapshot,seen,report}=replay.value
    stage='/stack/inspect/proof'
    const proof=readExternalJson(resolve(pcb,'../../agent-21a-verified.json'))
    const verified=verifyReplayProof(pcb,proof,report)
    record('inspect-source',{verified,target:seed.target,binding:target.binding})
    stage='/stack/inspect/session'
    const io=offline??cliSession({timeoutMs:120000})
    const result=await inspectRetention(target,snapshot,seen,io,(name,value)=>{
      record(name,value)
      if(name==='inspect-before')opened='unknown'
      if(name==='inspect-open')opened=true
      if(name==='inspect-closed')closed=true
    })
    if(!result.ok)return stop(result)
    assert(closed&&opened)
    record('inspect-pass',{classification:result.value,closed,verified})
    return result
  }catch{
    return stop(reject('REPLAY_MISMATCH',stage,'operator','来源或复算记录不一致，禁止恢复'))
  }
}

async function main(args:string[]){
  const [mode,probe,archive,request,factory,copy,pcb,audit]=args
  assert(args.length===8&&(mode==='inspect'||mode==='resume')&&args.every(s=>s.trim()))
  const run=mode==='inspect'?inspectStackCopy:resumeStackCopy
  const result=await run([probe,archive,request,factory,copy],pcb,audit)
  if(result.ok)console.log(JSON.stringify({classification:result.value,closed:true}))
  else{console.error(JSON.stringify(result.issues.map(({code,path})=>({code,path}))));process.exitCode=1}
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  await main(process.argv.slice(2)).catch(()=>{
    console.error('核对 inspect 或 resume 参数和仓外审计目录，禁止重放未确认操作');process.exitCode=1
  })
}
