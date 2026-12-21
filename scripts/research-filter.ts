import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {join,resolve,relative,isAbsolute,sep} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {compileFilter,experiment,resistors} from '../src/agents/research/filter.ts'
import {Knowledge} from '../src/agents/research/knowledge.ts'
import {researchProvider,type Budget} from '../src/agents/research/propose.ts'

const [mode,root,...extra]=process.argv.slice(2)
assert(root&&!extra.length&&['--plan','--reuse','--replay','--learn'].includes(mode))
const creating=mode==='--plan'||mode==='--reuse'
const rel=relative(resolve(import.meta.dirname,'..'),realpathSync(creating?resolve(root,'..'):root))
assert(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))
if(mode==='--learn'){
  console.log('patterns',new Knowledge().learn(root))
  process.exit(0)
}
const save=(name:string,data:unknown)=>writeFileSync(join(root,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'})
const read=(name:string)=>JSON.parse(readFileSync(join(root,name+'.json'),'utf8'))
const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const goal='设计一阶无源 RC 低通实验板，0–3.3V 信号，输入和输出各用一个两针接口，第一脚信号第二脚地。标称相对直流增益的 -3dB 截止频率 160±5 Hz。元件初始公差下应在 135–185 Hz 内。直流增益至少 0.98，信号源电阻与负载固定，按理想小信号模型。'
const instruction='只返回 JSON {parts:[{ref,spec,pins}],claims:{cutoffHz,gain}}。用 R C J 位号前缀，pins 必须为含 "1" 和 "2" 两个键的 JSON 对象，值只能为字符串 IN、OUT 或 GND，禁止数组。以 Hz 和 Ω 计算，截止频率按信号源串联电阻与滤波电阻之和再并联负载计算，增益用直流分压计算。由你选型与接线，给出考虑信号源和负载的标称截止频率和直流增益，精确至0.1Hz和0.0001。必须比较 candidates 中各组合的截止频率与目标，选择同时达到增益和截止频率要求的组合，claims 报告该组合的真实数据。经验仅作线索。'
const candidates=[...resistors].map(([spec,{ohm}])=>{
  const series=experiment.sourceOhm+ohm,load=experiment.loadOhm
  const effective=series*load/(series+load)
  return {spec,ohm,nf:100,cutoffHz:1/(2*Math.PI*effective*1e-7),gain:load/(load+series)}
})
const config={goal,experiment,candidates,available:['HDR2','100nF',...resistors.keys()]}
if(creating){
  mkdirSync(root)
  const db=new Knowledge()
  const history=db.experience('HDR2').filter(p=>p.pins.join(',')==='signal,ground')
  const input={...config,experience:history.slice(0,1).map(({spec,pins})=>({spec,pins}))}
  save('request',{taskId:randomUUID(),input,source:history[0]?.source??null})
  if(mode==='--reuse'){
    const prior=db.reuseFilter()
    assert(prior,'no verified design for this experiment')
    save('attempt-1',{content:JSON.stringify(prior.proposal),mode:'local-reuse',source:prior.source,http:0})
    save('accepted',{attempt:1})
  }else{
    const b:Budget={extract:0,plan:0,mode:'native',http:0,events:[]}
    const model=researchProvider(b,{...process.env,WISH_PROVIDER:'qwen',WISH_MODEL:'qwen-plus'})
    let correction='',previous=''
    for(let i=1;i<=3;i++){
      const start=Date.now()
      const r=await model.complete([{role:'system',content:instruction},{role:'user',content:JSON.stringify({input,previous,correction})}],[])
      save('attempt-'+i,{content:r.content,elapsed:Date.now()-start,http:b.http,usage:r.usage??null,correction})
      assert(r.finishReason==='stop'&&!r.toolCalls.length)
      try{
        const raw=JSON.parse(r.content)
        compileFilter(raw)
        save('accepted',{attempt:i})
        break
      }catch(e){
        previous=r.content.slice(0,3000)
        correction=(e as Error).message.slice(0,100)
        if(i===3)throw e
      }
    }
  }
}
const request=read('request')
const {experience,...recorded}=request.input
assert.deepEqual(recorded,config)
const {attempt}=read('accepted')
assert(Number.isInteger(attempt)&&attempt>=1&&attempt<=3)
const proposal=JSON.parse(read('attempt-'+attempt).content)
const {design,wiring,audit}=compileFilter(proposal)
const research={rules:'rc-lowpass-v1',revision:1,taskId:request.taskId,sources:hash(request),approval:hash({design,wiring,audit})}
const result={design,wiring,research}
if(creating)save('generated',result)
else assert.deepEqual(read('generated'),result)
console.log({attempt,experience,audit,parts:proposal.parts.map((p:{spec:string})=>p.spec)})
