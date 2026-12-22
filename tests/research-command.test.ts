import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'

function run(...args:string[]){
  return spawnSync(process.execPath,['src/cli.ts','agent','research','单个逻辑门，3.3V 供电','--online',...args],{
    windowsHide:true,encoding:'utf8',env:{...process.env,WISH_PROVIDER:'compatible',WISH_MODEL:'offline',
      WISH_TOOL_MODE:'text',WISH_OPENAI_BASE_URL:'http://127.0.0.1:1/v1',WISH_OPENAI_KEY:'fixture'}})
}

test('invalid catalog fails before model or library access, without disclosing local paths',()=>{
  const result=run('--blind','--cache','..','--catalog','../private-missing-index.json')
  assert.equal(result.status,1)
  const report=JSON.parse(result.stdout)
  assert.equal(report.status,'BLOCKED')
  assert.equal(report.issues[0].code,'INPUT_INVALID')
  assert.equal(report.http,0)
  assert.equal(report.blind,true)
  assert.equal(report.projectWritten,false)
  assert.doesNotMatch(result.stdout+result.stderr,/private-missing-index|fixture/)
})

test('catalog needs explicit external cache and flags cannot repeat',()=>{
  for(const args of [['--catalog','missing'],['--blind','--blind']]){
    const result=run(...args)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/用法/)
  }
})
