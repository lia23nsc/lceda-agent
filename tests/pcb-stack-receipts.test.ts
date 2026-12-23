import assert from 'node:assert/strict'
import {linkSync,mkdtempSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {loadStackCopy,readCopyReceipts} from '../scripts/pcb-stack-receipts.ts'
import {verifyStackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

function fixture(t:TestContext){
  const base=realpathSync(tmpdir()),dir=mkdtempSync(join(base,'stack-receipts-'))
  t.after(()=>{assert.equal(dirname(realpathSync(dir)),base);rmSync(dir,{recursive:true})})
  const {seed,owner}=seedFixture(),{input,target,name,team}=seed,{projectId,pcbUuid}=target
  const saved={...seed.saved,sourceSha256:'1'.repeat(64)},reopened={...seed.reopened,sourceSha256:'2'.repeat(64)}
  const before={...saved,sourceSha256:'3'.repeat(64)},sessionId=saved.sessionId
  const coupon={board:{...target,projectId:'f'.repeat(32)},name:'stack-probe-12345678-abc'}
  const factory={input,profileLine:17},summary={bytes:1193,sha256:'4'.repeat(64)},sessions=['probe','export']
  const verified=verifyStackSeed({...seed,saved,reopened});assert(verified.ok)
  const records:Record<string,unknown>={factory,template:summary,saved,reopened,before,save:{saved:true},
    'intent-import':{sourceProjectId:coupon.board.projectId,sourceName:coupon.name,sourceSha256:summary.sha256,
      bytes:summary.bytes,newProjectName:name,teamUuid:team,sessionId},
    imported:{...owner,sessionId,sha256:summary.sha256},'intent-save':{projectId,pcbUuid,sessionId,sourceSha256:before.sourceSha256},
    verification:{...verified,value:{...verified.value,profileLine:factory.profileLine}},summary:{profile:input.profile,imported:true,
      verified:true,deliverable:false,referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'}}
  for(const [step,{sessionId}] of Object.entries({saved,reopened})){
    records['intent-'+step]=records['closed-'+step]={projectId,sessionId}
    records['open-'+step]={...target,sessionId}
  }
  const path=(key:string)=>join(dir,key+'.json')
  const write=(key:string,value:unknown=records[key])=>writeFileSync(path(key),JSON.stringify(value,null,2))
  for(const key of Object.keys(records))write(key)
  return {records,path,write,sessions,coupon,expected:{target,name,team,saved,reopened},
    load:()=>readCopyReceipts(dir,{coupon,factory,summary},sessions)}
}

test('禁止中断、副本回执缺项和额外文件，即使已记录成功摘要',t=>{
  const f=fixture(t)
  for(const key of ['stopped','extra']){
    f.write(key,{cleanupPending:false});assert.throws(f.load);unlinkSync(f.path(key))
  }
  for(const key of Object.keys(f.records)){
    unlinkSync(f.path(key));assert.throws(f.load,Error,key);f.write(key)
  }
  assert.deepEqual(f.load(),f.expected)
})

test('逐项核对源模板、板厂资料、导入身份、两次实际层表、会话与关窗',t=>{
  const f=fixture(t)
  for(const [key,change] of Object.entries({factory:{profileLine:2},template:{bytes:1192},'intent-import':{sourceName:'other'},
    imported:{sha256:'0'.repeat(64)},'intent-saved':{sessionId:'export'},'intent-reopened':{projectId:'0'.repeat(32)},
    'open-saved':{pageUuid:'1'.repeat(16)},'open-reopened':{schematicUuid:'1'.repeat(16)},
    'closed-saved':{sessionId:'reopened'},'closed-reopened':{projectId:'1'.repeat(32)},'intent-save':{sourceSha256:'0'.repeat(64)},
    save:{saved:false},before:{phys:[]},saved:{sourceSha256:'5'.repeat(64)},reopened:{stack:{count:2}},
    verification:{value:{receiptSha256:'f'.repeat(64)}},summary:{deliverable:true}})){
    f.write(key,{...f.records[key] as object,...change});assert.throws(f.load,Error,key);f.write(key)
  }
  f.sessions.push('saved');assert.throws(f.load);f.sessions.pop()
  f.coupon.board.projectId=f.expected.target.projectId;assert.throws(f.load)
})

test('大回执禁止链接、超限或重复 JSON 字段',t=>{
  const f=fixture(t),name=f.path('before')
  writeFileSync(name,'{"sessionId":"other",'+JSON.stringify(f.records.before).slice(1));assert.throws(f.load)
  writeFileSync(name,' '.repeat(4*1024*1024)+JSON.stringify(f.records.before));assert.throws(f.load)
  unlinkSync(name);linkSync(f.path('saved'),name);assert.throws(f.load)
})

test('入口拒绝仓内来源，错误不携带原始路径和回执',()=>{
  assert.throws(()=>loadStackCopy('.','.','sensitive-request','.','.'),{message:'STACK_COPY_RECEIPTS'})
})
