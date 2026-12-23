import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {researchCommand} from '../src/agents/research/command.ts'
import {stackBoardRequest} from '../src/agents/research/pcb-project.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

const board={minX:0,minY:0,maxX:1600,maxY:1200,marginMil:40,gapMil:20,maxBypassMm:5,minThermalMm:10}
const ground={minNeckMil:6,maxReturnMil:80,maxDetourMil:80}
const raw={version:4,board,ports:[],sides:'prefer-top',ground}

test('整板只接受核准副本的物理层和布线规则，旧版、额外字段、回流冲突和过期副本均停止',()=>{
  const {seed}=seedFixture(),{via,finish,...rules}=seed.input.rules
  for(const invalid of [null,{...raw,version:3},{...raw,rules},{...raw,projectId:seed.target.projectId},
    {...raw,ground:{...ground,minNeckMil:6.1}},{...raw,ground:{...ground,maxReturnMil:60}},
    {...raw,board:{...board,maxX:1e7}},{...raw,sides:'bottom'}])assert(!stackBoardRequest(invalid,seed).ok)
  for(const other of [{...seed,target:{...seed.target,pcbUuid:'f'.repeat(16)}},
    {...seed,input:{...seed.input,ground:'VCC'}},{...seed,reopened:seed.saved}])assert(!stackBoardRequest(raw,other).ok)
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
