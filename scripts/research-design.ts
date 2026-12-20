import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {runResearchDesign} from '../src/agents/research/run.ts'

import {copyFileSync,existsSync,readdirSync,realpathSync} from 'node:fs'
import {resolve,relative,isAbsolute,sep} from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {digestPlan,checkFrozenRequest} from '../src/agents/research/run.ts'
import {readShtDocument} from '../src/agents/research/review.ts'
import {sensorGoal,planSensor,researchProvider,type Budget} from '../src/agents/research/propose.ts'
import {compileSensor} from '../src/agents/research/compile.ts'
const args=process.argv.slice(2)
const external=(dir:string)=>{
  const rel=relative(resolve(import.meta.dirname,'..'),realpathSync(dir))
  assert(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep),'输出须在仓库外')
}
const load=(dir:string,name:string)=>JSON.parse(readFileSync(join(dir,name),'utf8'))
const save=(dir:string,name:string,data:unknown)=>writeFileSync(join(dir,name),JSON.stringify(data),{flag:'wx'})
const rules='sht-standard-v1'
if(args[0]==='--extract'){
  assert(args.length===4&&args[2]==='--out')
  const request=sensorGoal(readFileSync(args[1],'utf8').trim())
  external(resolve(args[3],'..'))
  mkdirSync(args[3])
  save(args[3],'request.json',{...request,revision:1,taskId:randomUUID()})
  process.exit(0)
}
if(args[0]==='--plan'){
  assert(args.length===7&&args[2]==='--input'&&args[4]==='--model'&&args[5]==='--out')
  const [_,source,,input,,,dest]=args
  const request=load(input,'request.json')
  const {taskId,revision,...goal}=request
  assert.deepEqual(sensorGoal(request.goal),goal)
  assert(taskId&&revision===1)
  const facts=readShtDocument(join(source,'source.pdf'))
  assert.deepEqual(load(source,'research.json').facts,facts)
  external(resolve(dest,'..'))
  mkdirSync(dest)
  copyFileSync(join(source,'source.pdf'),join(dest,'source.pdf'))
  const budget:Budget={mode:process.env.WISH_TOOL_MODE==='text'?'text':'native',extract:0,plan:0,http:0,events:[]}
  const env={...process.env,WISH_PROVIDER:process.env.WISH_PROVIDER||'qwen',WISH_MODEL:process.env.WISH_MODEL||'qwen-plus'}
  const provider=researchProvider(budget,env)
  const result=await planSensor(request.goal,facts,provider,budget)
  save(dest,'usage.json',{provider:provider.id,model:env.WISH_MODEL,budget})
  if(!result.ok)throw Error(result.issues[0].code)
  const plan={rules,request,facts,compiled:result.value,usage:digestPlan(load(dest,'usage.json'))}
  save(dest,'plan.json',plan)
  console.log(digestPlan(plan),budget.plan,budget.http)
  process.exit(0)
}
if(args[0]==='--build'||args[0]==='--resume'){
  const resume=args[0]==='--resume'
  assert(args[2]==='--approved'&&(resume?args.length===4:args.length===6&&args[4]==='--out'))
  const dest=resume?args[1]:args[5],source=resume?dest:args[1]
  external(source)
  const plan=load(source,'plan.json')
  assert(plan.rules===rules&&digestPlan(plan)===args[3]&&plan.usage===digestPlan(load(source,'usage.json')))
  checkFrozenRequest(plan.request,plan.compiled,load(source,'usage.json'))
  const facts=readShtDocument(join(source,'source.pdf'))
  assert.deepEqual(plan.facts,facts)
  const spec=sensorGoal(plan.request.goal)
  const compiled=compileSensor(plan.compiled.parts,spec.limits,{...facts,bypassNF:spec.bypassNF},facts.address)
  assert.deepEqual(compiled,plan.compiled)
  const research={taskId:plan.request.taskId,revision:plan.request.revision,approval:args[3],rules,sources:facts.digest}
  const generated={research,design:compiled.design,wiring:compiled.wiring}
  const eda=join(dest,'eda'),file=join(dest,'generated.json')
  const flags:string[]=[]
  if(!resume){
    external(resolve(dest,'..'))
    mkdirSync(dest)
    for(const f of ['plan.json','usage.json','source.pdf'])copyFileSync(join(source,f),join(dest,f))
    save(dest,'generated.json',generated)
  }else{
    assert.deepEqual(load(dest,'generated.json'),generated)
    const files=readdirSync(eda)
    assert(!files.some(f=>/WIRE|pass.json|start.json/.test(f))&&files.some(f=>f.startsWith('closed-')))
    for(const f of files.filter(f=>/^intent-/.test(f))){
      const intent=load(eda,f)
      assert.deepEqual(intent.research,research)
      assert(existsSync(join(eda,intent.seq+'-'+intent.stage+'.json')),'WRITE_UNCERTAIN')
    }
    flags.push(files.some(f=>f.endsWith('-PLACE.json'))?'--resume-placed':'--resume-empty')
  }
  execFileSync(process.execPath,[join(import.meta.dirname,'p11-accept.ts'),file,eda,...flags],{stdio:'inherit'})
  sealRun(dest)
  console.log(JSON.stringify(verifyRun(dest)))
  process.exit(0)
}

const [mode,folder,flag,out,...extra]=process.argv.slice(2)
if(mode!=='--fixture'||flag!=='--out'||!folder||!out||extra.length)throw Error('当前仅支持离线模拟')
const read=(name:string)=>JSON.parse(readFileSync(join(folder,name),'utf8'))
const input=read('input.json'),receipts=read('receipts.json')
mkdirSync(out)
const report=await runResearchDesign(input,async(stage)=>{
 const record=receipts.shift()
 if(record?.stage!==stage)throw Error('回执顺序不符')
 return record.result
})
if(receipts.length)throw Error('存在未使用回执')
writeFileSync(join(out,'fixture.json'),JSON.stringify(report),{flag:'wx'})
import {createHash} from 'node:crypto'
import {verifyRun,sealRun} from '../src/agents/research/verify.ts'
const manifest:Record<string,unknown>={}
writeFileSync(join(out,'reference.json'),readFileSync(join(folder,'reference.json')),{flag:'wx'})
for(const name of ['reference.json','fixture.json']){
 const bytes=readFileSync(join(out,name))
 manifest[name]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest),{flag:'wx'})
console.log(JSON.stringify(verifyRun(out)))
