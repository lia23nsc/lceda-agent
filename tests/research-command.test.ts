import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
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
  for(const args of [['--catalog','missing'],['--blind','--blind'],['--draw'],['--draw','--verify'],
    ['--draw','../one','--draw','../two'],['--draw','../one','--verify']]){
    const result=run(...args)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/用法/)
  }
})

test('draw rejects repository and existing directories before invoking the provider or the editor',()=>{
  for(const dir of ['tests/private-output','..']){
    const result=run('--draw',dir)
    assert.equal(result.status,1)
    const report=JSON.parse(result.stdout)
    assert.equal(report.status,'BLOCKED')
    assert.equal(report.issues[0].path,'/draw/input')
    assert.equal(report.http,0)
    assert.equal(report.projectWritten,false)
    assert.doesNotMatch(result.stdout+result.stderr,/private-output|fixture/)
  }
})

test('a table requires an external catalog and a complete binary definition before source access',t=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'logic-table-')),table=join(dir,'private.json')
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const flags=['--table',table,'--netlist'],catalog=['--cache',dir,'--catalog',join(dir,'missing.json')]
  for(const args of [flags,[...flags,...catalog,'--ref','U1'],['--table',table,...catalog]]){
    const r=run(...args)
    assert.notEqual(r.status,0)
    assert.match(r.stderr,/用法/)
  }
  for(const [raw,path] of [['{','/table'],[JSON.stringify({inputs:['L','R'],outputs:['OUT'],rows:['0','1']}),'/rows']]){
    writeFileSync(table,raw)
    const r=run(...flags,...catalog)
    assert.equal(r.status,1)
    const report=JSON.parse(r.stdout)
    assert.equal(report.issues[0].path,path)
    assert.equal(report.http,0)
    assert.equal(report.projectWritten,false)
    assert.doesNotMatch(r.stdout+r.stderr,/private.json|fixture/)
  }
})
