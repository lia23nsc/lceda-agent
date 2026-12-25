import assert from 'node:assert/strict'
import {linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {loadStackCopy,readCopyReceipts,sourceSessions} from '../scripts/pcb-stack-receipts.ts'
import {verifyStackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

function fixture(t:TestContext,n:4|6|8=4){
  const base=realpathSync(tmpdir()),dir=mkdtempSync(join(base,'stack-receipts-'))
  t.after(()=>{assert.equal(dirname(realpathSync(dir)),base);rmSync(dir,{recursive:true})})
  const {seed,owner}=seedFixture(n),{input,target,name,team}=seed,{projectId,pcbUuid}=target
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
  return {dir,records,path,write,sessions,coupon,expected:{target,name,team,saved,reopened},
    load:()=>readCopyReceipts(dir,{coupon,factory,summary},sessions)}
}

test('六八层源板只接受设层存关、独立重开双读及另窗导出的完整记录，禁用四层历史失败例外',t=>{
  for(const n of [6,8] as const){
    const f=fixture(t,n);assert.deepEqual(f.load(),f.expected)
    const probe=join(f.dir,'probe'),archive=join(f.dir,'archive'),pair=join(probe,'read-twice')
    for(const dir of [probe,pair,archive])mkdirSync(dir)
    const {board:target,name}=f.coupon,{projectId,pcbUuid}=target,board={...target,sessionId:'read'}
    const {stack,phys}=f.expected.saved,input=seedFixture(n).seed.input,factory={input}
    const source=[`{"type":"DOCHEAD"}||{"docType":"PCB","client":"test","uuid":"${pcbUuid}","updateTime":1,"version":"1"}|`,...phys,''].join('\n')
    const sha=(s:string)=>createHash('sha256').update(s).digest('hex'),sourceSha256=sha(source)
    const record={projectId,pcbUuid,sessionId:'read',stack,phys},reading={...record,sourceSha256}
    const created={projectId,sessionId:'layers'},reopen={projectId,sessionId:'read'},key={...created,pcbUuid},exported={projectId,sessionId:'export'}
    const meta={bytes:5,sha256:sha('bytes')},summary={sourceSha256,originalSha256:meta.sha256}
    const prepared={coupon:{board,name,reading,input,createdSession:'layers'},input,factory,summary,documents:new Map<string,Buffer>()}
    const json=(path:string,value:unknown)=>writeFileSync(path,JSON.stringify(value,null,2))
    const setup=(dir:string,data:Record<string,unknown>)=>{for(const [k,v] of Object.entries(data))json(join(dir,k+'.json'),v)}
    setup(probe,{factory,'intent-create':{name,sessionId:'layers'},created,'intent-layers':{...key,count:n},'layers-set':{changed:true},
      layers:{...reading,...key},'open-layers':{...target,...created},'closed-layers':created,'intent-save-layers':key,'save-layers':{saved:true},
      reopened:reading,'intent-reopened':reopen,'open-reopened':board,'closed-reopened':reopen,
      summary:{profile:input.profile,mode:'count-only',verified:false,deliverable:false}})
    setup(pair,{first:{...record,source},second:{...record,source},intent:{...reopen,pcbUuid},closed:reopen})
    setup(archive,{'intent-reopen':exported,'intent-export':{...exported,pcbUuid,format:'epro2'},closed:exported,
      reading:{...board,...exported,stack,phys,sourceSha256},archive:meta,summary:{...meta,entries:4,imported:false,verified:false,deliverable:false}})
    writeFileSync(join(archive,'original.epro2'),'bytes')
    const check=()=>sourceSessions(probe,archive,prepared)
    assert.deepEqual(check(),['layers','read','export'])
    setup(pair,{first:{...record,source:source.replace('test','edit')}});assert.throws(check)
    setup(pair,{first:{...record,source}})
    setup(archive,{closed:reopen});assert.throws(check);setup(archive,{closed:exported})
    writeFileSync(join(archive,'original.epro2'),'other');assert.throws(check)
    writeFileSync(join(archive,'original.epro2'),'bytes');assert.deepEqual(check(),['layers','read','export'])
    for(const dir of [probe,pair,archive]){
      const path=join(dir,'stopped.json');json(path,{stage:dir===archive?'zip':'verify',cleanupPending:false})
      assert.throws(check);unlinkSync(path)
    }
    setup(probe,{'intent-layers':{...key,count:4}});assert.throws(check)
    setup(probe,{'intent-layers':{...key,count:n},'closed-layers':reopen});assert.throws(check)
  }
})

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
