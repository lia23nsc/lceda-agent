import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const env={...process.env,WISH_PROVIDER:'compatible',WISH_MODEL:'offline',WISH_OPENAI_KEY:'test',
  WISH_OPENAI_BASE_URL:'http://127.0.0.1:1/v1',WISH_CONFIRMED_CLAIMS:''}
const goal='外供控制板'
const raw={version:1,taskId:'test',revision:1,goal,locks:[],claims:[],sourceSetId:'set'}
function run(data:unknown,...args:string[]){
  const file=join(mkdtempSync(join(tmpdir(),'arch-')),'task.json')
  writeFileSync(file,JSON.stringify(data))
  return spawnSync(process.execPath,['src/cli.ts','agent','research',goal,'--online','--architecture',file,...args],
    {env,encoding:'utf8',windowsHide:true})
}
test('架构入口先校对原文和未确认参数，不发请求或写工程',()=>{
  for(const [data,code] of [[raw,'NEED_INPUT'],[{...raw,goal:'其他'},'INPUT_INVALID']]){
    const r=run(data)
    assert.equal(r.status,1)
    assert(r.stdout.includes('BLOCKED'),'缺少架构阻塞报告')
    const report=JSON.parse(r.stdout)
    assert.deepEqual([report.calls,report.http,report.projectWritten,report.issues[0].code],[0,0,false,code])
  }
  for(const flag of ['--verify','--netlist','--draw']){
    const r=run(raw,flag,...flag==='--draw'?['out']:[])
    assert(r.status!==0&&!r.stdout.includes('ARCHITECTURE_PLANNED'))
  }
})
