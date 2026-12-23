import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {researchCommand} from '../src/agents/research/command.ts'

test('系统规划与逻辑目录互斥，资料或条件有误时不得调用模型、查库或创建工程',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'research-system-')),path=join(dir,'spec.json')
  const env=process.env,exit=process.exitCode
  t.after(()=>{process.env=env;process.exitCode=exit;rmSync(dir,{recursive:true})})
  process.env={WISH_PROVIDER:'compatible',WISH_MODEL:'test',WISH_TOOL_MODE:'text',
    WISH_OPENAI_BASE_URL:'http://127.0.0.1:11434/v1',WISH_OPENAI_KEY:'test'}
  const reports:string[]=[]
  t.mock.method(console,'log',(s:string)=>reports.push(s))
  const goal='外部 3.3 V 供电的温湿度采集板，采用 I2C，保留 SWD 和复位接口'
  const args=[goal,'--online','--system',path,'--netlist']
  for(const flags of [['--catalog',path,'--cache',dir],['--ref','U1'],['--table',path],['--verify'],['--system',path]])
    await assert.rejects(researchCommand([...args,...flags]),/用法/)
  await assert.rejects(researchCommand(args.slice(0,-1)),/用法/)
  const draw=['--draw',join(dir,'new')]
  await assert.rejects(researchCommand([...args,...draw]),/用法/)
  const pcb=['--pcb',join(dir,'private-board.json')]
  for(const invalid of [[...args,...pcb],[goal,'--online',...draw,...pcb],[...args.slice(0,-1),...draw,...pcb,...pcb]])
    await assert.rejects(researchCommand(invalid),/用法/)
  assert.equal(reports.length,0)
  await researchCommand([...args.slice(0,-1),...draw,...pcb])
  const r=JSON.parse(reports.pop()!)
  assert.deepEqual([r.issues[0].path,r.projectWritten,r.http],['/pcb/input',false,0])
  const board={minX:0,minY:0,maxX:1600,maxY:1200,marginMil:40,gapMil:20,maxBypassMm:5,minThermalMm:10}
  const rules={signalMil:7,powerMil:10,groundMil:10,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:12,viaDiameterMil:24}
  for(const hole of [24,12]){
    writeFileSync(pcb[1],JSON.stringify({version:2,board,ports:[],rules:{...rules,viaHoleMil:hole}}))
    await researchCommand([...args.slice(0,-1),...draw,...pcb])
    const reported=JSON.parse(reports.pop()!)
    assert.equal(reported.issues[0].path==='/pcb/input',hole===24)
    assert.deepEqual([reported.status,reported.projectWritten,reported.http],['BLOCKED',false,0])
  }
  for(const file of ['source.pdf','sensor.pdf'])writeFileSync(join(dir,file),'private-content')
  const input={version:1,conditions:{},documents:{controller:'source.pdf',sensor:'sensor.pdf'}}
  for(const [raw,code] of [[{...input,version:2},'INPUT_INVALID'],[{...input,mpn:'private-name'},'INPUT_INVALID'],
    [{...input,documents:{...input.documents,sensor:'../source.pdf'}},'INPUT_INVALID'],[input,'INPUT_INVALID']]){
    writeFileSync(path,JSON.stringify(raw))
    await researchCommand(args)
    const text=reports.pop()!,r=JSON.parse(text)
    assert.equal(r.issues[0].code,code)
    assert.deepEqual([r.status,r.projectWritten,r.calls,r.http,r.candidateOrigin],['BLOCKED',false,0,0,'reviewed-system'])
    assert.doesNotMatch(text,/private-|source\.pdf|sensor\.pdf/)
    await researchCommand([...args.slice(0,-1),...draw])
    const bad=JSON.parse(reports.pop()!)
    assert.deepEqual([bad.status,bad.projectWritten,bad.calls,bad.http,bad.issues[0].code],['BLOCKED',false,0,0,code])
  }
})
