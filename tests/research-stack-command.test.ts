import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {researchCommand} from '../src/agents/research/command.ts'
import {prepareStackSignals,verifyStackSignalEvidence} from '../src/agents/research/pcb-stack-signal-evidence.ts'
import {stackBoardRequest} from '../src/agents/research/pcb-project.ts'
import {signalGroupFixture} from './research-pcb-signal-groups-fixture.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

const board={minX:0,minY:0,maxX:1600,maxY:1200,marginMil:40,gapMil:20,maxBypassMm:5,minThermalMm:10}
const ground={minNeckMil:6,maxReturnMil:80,maxDetourMil:80}
const raw={version:4,board,ports:[],sides:'prefer-top',ground}

test('整板机械输入拒绝过期读回，电源和参考地由绑定分组证据核验',()=>{
  const {seed}=seedFixture(),{via,finish,...rules}=seed.input.rules
  for(const invalid of [null,{...raw,version:3},{...raw,rules},{...raw,projectId:seed.target.projectId},
    {...raw,ground:{...ground,minNeckMil:6.1}},{...raw,ground:{...ground,maxReturnMil:60}},
    {...raw,board:{...board,maxX:1e7}},{...raw,sides:'bottom'}])assert(!stackBoardRequest(invalid,seed).ok)
  for(const other of [{...seed,target:{...seed.target,pcbUuid:'f'.repeat(16)}},{...seed,reopened:seed.saved}])
    assert(!stackBoardRequest(raw,other).ok)
  // Mechanical stack reads cannot establish a ground net. The routing evidence gate does that later.
  assert(stackBoardRequest(raw,{...seed,input:{...seed.input,ground:'VCC'}}).ok)
  const parsed=stackBoardRequest(raw,seed)
  assert(parsed.ok);assert.deepEqual(parsed.value,{board,ports:[],sides:'prefer-top',ground,rules})
})

test('整板必须有独立输出和系统条件，拒绝错误输入时零模型请求、零工程写入、不公开副本身份',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'stack-command-')),output=join(dir,'new'),path=join(dir,'private-board.json')
  const env=process.env,exit=process.exitCode,{seed}=seedFixture()
  t.after(()=>{process.env=env;process.exitCode=exit;rmSync(dir,{recursive:true})})
  process.env={WISH_PROVIDER:'compatible',WISH_MODEL:'test',WISH_TOOL_MODE:'text',
    WISH_OPENAI_BASE_URL:'http://127.0.0.1:11434/v1',WISH_OPENAI_KEY:'test'}
  const logs:string[]=[]
  t.mock.method(console,'log',(s:string)=>logs.push(s))
  const base=['采集板','--online'],draw=['--draw',output],system=['--system',join(dir,'private-request.json')],pcb=['--pcb',path]
  for(const flags of [draw,[...system,...draw],[...system,'--netlist'],[...system,...pcb]])
    await assert.rejects(researchCommand([...base,...flags],seed),/用法/)
  for(const item of [{...raw,version:1},{...raw,ground:null},{...raw,rules:seed.input.rules},raw]){
    writeFileSync(path,JSON.stringify(item))
    await researchCommand([...base,...system,...draw,...pcb],seed)
    const s=logs.pop()!,r=JSON.parse(s)
    assert.deepEqual([r.status,r.projectWritten,r.calls,r.http],['BLOCKED',false,0,0])
    assert(!s.includes(seed.target.projectId)&&!s.includes('private-')&&!existsSync(output))
    if(item!==raw)assert.match(r.issues[0].path,/^\/pcb/)
  }
})

for(const count of [6,8] as const)test(`${count} 层整板调用前绑定核准供电与相邻参考地，重开后复算分组`,()=>{
  const {seed}=seedFixture(count),system=signalGroupFixture({},'I2C2','VCC','GND')
  const mechanical=stackBoardRequest(raw,seed);assert(mechanical.ok)
  const groups=prepareStackSignals(seed,system);assert(groups.ok)
  const {plan,evidence}=groups.value
  assert.deepEqual(plan.copper.filter(c=>c.role==='power').map(c=>c.net),['VCC','VCC'])
  assert.deepEqual(plan.copper.filter(c=>c.role==='signal').map(c=>c.referenceId),[15,count===6?18:20])
  assert.deepEqual(evidence.report.supplyNets,['VCC']);assert.equal(evidence.report.groups.length,6)
  const reopened=structuredClone(system.design),retained=JSON.parse(JSON.stringify(evidence))
  assert.deepEqual(retained.target,seed.target);assert.deepEqual(retained.stack,plan)
  assert(verifyStackSignalEvidence(seed,reopened,retained,['VCC']).ok)
  assert(!verifyStackSignalEvidence(seed,reopened,retained,['GND']).ok)
  assert(!verifyStackSignalEvidence(seed,reopened,{...retained,report:{...retained.report,groups:[]}},['VCC']).ok)
  const misbound={...retained,target:{...retained.target,pcbUuid:'e'.repeat(16)}}
  assert(!verifyStackSignalEvidence(seed,reopened,misbound,['VCC']).ok)
  const wrongStack={...retained,stack:{...retained.stack,rules:{...retained.stack.rules,clearanceMil:retained.stack.rules.clearanceMil+1}}}
  assert(!verifyStackSignalEvidence(seed,reopened,wrongStack,['VCC']).ok)
  const wrongGround={...seed,input:{...seed.input,ground:'VCC'}}
  assert(!verifyStackSignalEvidence(wrongGround,reopened,retained,['VCC']).ok)
  reopened.compiled.wiring.nets[0].pins.pop()
  assert(!verifyStackSignalEvidence(seed,reopened,retained,['VCC']).ok)

  const wrong=structuredClone(seed)
  for(const role of wrong.input.roles)if(role.kind==='power')role.net='SDA'
  assert(stackBoardRequest(raw,wrong).ok)
  assert(!prepareStackSignals(wrong,system).ok)
  const split=structuredClone(seed)
  split.input.roles[2]={kind:'power',net:'SDA'}
  assert(!stackBoardRequest(raw,split).ok)
  const ref=structuredClone(seed)
  ref.input.roles[1]={kind:'power',net:'VCC'}
  assert(!stackBoardRequest(raw,ref).ok)
  const named=signalGroupFixture()
  assert(!prepareStackSignals(seed,named).ok)
  const renamed=structuredClone(seed)
  renamed.input.ground='RETURN'
  for(const role of renamed.input.roles)if(role.kind==='power')role.net='VIN'
  assert(prepareStackSignals(renamed,named).ok)
})
