import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import type {LlmProvider} from '../src/agent/types.ts'
import {ModelFailure} from '../src/agents/model-session.ts'
import {reject,type Gate} from '../src/agents/research/fact.ts'
import type {SystemMatch,SystemSpec} from '../src/agents/research/system-library.ts'
import {planSystem,type SystemConditions} from '../src/agents/research/system-plan.ts'

const goal='设计一块外部 3.3 V 供电的温湿度采集板，采用 I2C，保留 SWD 调试和复位接口。'
const choice={modules:['control','temperature-humidity','external-power','debug','reset'],i2c:'I2C2'}
function fixture():SystemConditions{
  return {supply:{minMv:3200,maxMv:3400,limitMa:50},controllerMa:30,
    mode:{clock:'HSI',boot:'flash',heater:false,swd:true,i2cHz:100000,i2c:'auto',busCapPf:100},
    debug:{loadMa:0,rx:{lowMv:900,highMv:2400,maxMv:3400},tx:{lowMv:400,highMv:2800,maxMv:3400}},
    ports:{pitchMm:2.54,power:['VCC','GND'],reset:['NRST','GND'],debug:['VCC','SWDIO','SWCLK','GND']}}
}
function observe(drafts:unknown[]=[choice],receipt?:Gate<SystemMatch[]>){
  const prompts:string[]=[],queries:(readonly SystemSpec[])[]=[],errors:string[]=[]
  const provider:LlmProvider={id:'fixture',async complete(messages,tools){
    assert.deepEqual(tools,[]);prompts.push(JSON.stringify(messages))
    const draft=drafts[Math.min(prompts.length-1,drafts.length-1)]
    if(draft instanceof Error)throw draft
    return {content:JSON.stringify(draft),finishReason:'stop',toolCalls:[]}
  }}
  async function lookup(specs:readonly SystemSpec[]){
    queries.push(specs)
    return receipt??reject('PART_MISMATCH','/library','research','未查到')
  }
  const run=(input:Parameters<typeof planSystem>[0])=>planSystem(input,provider,i=>errors.push(i),lookup)
  return {prompts,errors,queries,run}
}

test('无可核实资料、未知或互相冲突的用途及额外条件在模型和系统库之前阻断',async()=>{
  const documents={controller:Buffer.alloc(0),sensor:Buffer.alloc(0)},conditions=fixture(),f=observe()
  for(const text of ['', '设计 SWD 调试板',goal+'再加蜂鸣器',goal+'加串口',goal+'支持震动检测',goal+'不要调试',
    goal+'增加两路温湿度采集',goal+'加入加热功能',goal+'使用 5V',goal+'I2C1 和 I2C2',goal+'400 kHz',
    goal+'外部时钟',goal+'3.4001 V',goal+'使用内部供电']){
    const r=await f.run({goal:text,conditions,documents})
    assert(!r.ok&&r.issues[0].path==='/goal',text)
  }
  const r=await f.run({goal,conditions,documents})
  assert(!r.ok&&r.issues[0].code==='SOURCE_UNVERIFIED')
  const locked=fixture();locked.mode.i2c='I2C2'
  for(const bus of ['I2C 100 kHz','I2C2 100 kHz','I²C 100000 Hz']){
    const r=await f.run({goal:`3V3 供电，${bus} 温湿度采集板`,conditions:locked,documents})
    assert(!r.ok&&r.issues[0].code==='SOURCE_UNVERIFIED',bus)
  }
  for(const change of [{bootOhm:null},{pullupOhm:0},{bus:'wrong'}]){
    const r=await f.run({goal,conditions:{...conditions,...change} as SystemConditions,documents})
    assert(!r.ok&&r.issues[0].code==='INPUT_INVALID')
  }
  assert.equal(f.prompts.length+f.queries.length,0)
})

if(process.env.LCEDA_ST_REVIEWED_PDF&&process.env.LCEDA_SHT_REVIEWED_PDF){
  const documents={controller:readFileSync(process.env.LCEDA_ST_REVIEWED_PDF),sensor:readFileSync(process.env.LCEDA_SHT_REVIEWED_PDF)}
  const input={goal,conditions:fixture(),documents}
  test('制造约束只传给宿主，同族不能替换用户锁定或未审核的订货号',async()=>{
    for(const suffix of ['使用 SHT40-AD1B-R3','使用 SHT41-AD1B-R3','使用 SHT41','使用 SHT41-AD1B-R2 和 SHT40-AD1B-R3']){
      const f=observe(),r=await f.run({...input,requirePcb:true,goal:goal+suffix})
      assert(!r.ok&&r.issues[0].path==='/goal',suffix)
      assert.equal(f.prompts.length+f.queries.length,0)
    }
    for(const suffix of ['', '采用 SHT41-AD1B-R2']){
      const f=observe(),r=await f.run({...input,requirePcb:true,goal:goal+suffix})
      assert(!r.ok&&r.issues[0].code==='PART_MISMATCH')
      assert.equal(f.queries.length,1)
      assert.deepEqual(f.queries[0].find(s=>s.kind==='sensor'),{kind:'sensor',pdf:documents.sensor,requirePcb:true})
      if(!suffix)assert.doesNotMatch(f.prompts.join(''),/SHT4|requirePcb/)
    }
  })
  test('遗漏总线控制端时，改稿提示定位具体功能依赖，不提供物料或连线',async()=>{
    const f=observe([{...choice,modules:choice.modules.slice(1)},choice])
    await f.run(input)
    const correction=JSON.parse(f.prompts[1]).at(-1).content
    assert.match(correction,/缺少 control/)
    assert.doesNotMatch(correction,/STM32|SHT4|SWDIO|4700|10000/)
    assert.equal(f.queries.length,1)
  })
  test('缺少功能、添加额外器件或越过用户实例约束不得查库，模型拒绝及预算错误直返',async()=>{
    const conditions=fixture();conditions.mode.i2c='I2C1'
    for(const draft of [choice,{...choice,i2c:'I2C3'},{...choice,i2c:'I2C1',pins:{}},
      {...choice,i2c:'I2C1',modules:choice.modules.slice(1)},{...choice,i2c:'I2C1',modules:[...choice.modules,'usb']}]){
      const f=observe([draft]),r=await f.run({...input,conditions})
      assert(!r.ok&&r.issues[0].code==='PLAN_INVALID')
      assert.equal(f.queries.length,0);assert.deepEqual(f.errors,['INVALID_DRAFT','INVALID_DRAFT'])
    }
    for(const [draft,code] of [[{unsupported:true},'INSUFFICIENT_BASIS'],[new ModelFailure('CALL_BUDGET'),'CALL_BUDGET']] as const){
      const f=observe([draft]),r=await f.run(input)
      assert(!r.ok&&r.issues[0].code===code)
      assert.equal(f.prompts.length,1);assert.equal(f.queries.length,0)
    }
  })
  test('电容增大选用较小上拉，电源余量收紧提高上拉，锁定不合格和供电不足均不查库',async()=>{
    for(const [busCapPf,limitMa,expected] of [[100,50,4700],[200,50,2400],[100,31.55,10000]]){
      const f=observe([{},choice]),conditions=fixture()
      conditions.mode.busCapPf=busCapPf;conditions.supply.limitMa=limitMa
      const r=await f.run({...input,conditions})
      assert(!r.ok&&r.issues[0].code==='PART_MISMATCH')
      assert.deepEqual(f.errors,['INVALID_DRAFT']);assert.equal(f.queries.length,1)
      assert.deepEqual(f.queries[0].filter(s=>s.kind==='resistor').map(s=>s.ohm),[...new Set([expected,10000])])
      assert.doesNotMatch(f.prompts.join(''),/STM32|SHT4|PA13|VCC|GND|BOOT0|4700|10000\b|SWDIO|sha256|%PDF/i)
    }
    const f=observe(),conditions=fixture()
    conditions.supply.minMv=3000;conditions.supply.maxMv=3250
    const r=await f.run({...input,goal:'3.2 V 供电温湿度采集板',conditions})
    assert(!r.ok&&r.issues[0].code==='PART_MISMATCH')
    assert.deepEqual(f.queries[0].filter(s=>s.kind==='resistor').map(s=>s.ohm),[4700,9100])
    for(const edit of [(q:SystemConditions)=>q.mode.busCapPf=401,(q:SystemConditions)=>q.pullupOhm=390,
      (q:SystemConditions)=>q.pullupOhm=12000,(q:SystemConditions)=>q.bootOhm=100,
      (q:SystemConditions)=>q.supply.limitMa=31]){
      const f=observe(),conditions=fixture();edit(conditions)
      const r=await f.run({...input,conditions})
      assert(!r.ok&&r.issues[0].code==='ELECTRICAL',String(edit))
      assert.equal(f.prompts.length+f.queries.length,0)
    }
  })
  if(process.env.LCEDA_SYSTEM_LIBRARY_JSON&&process.env.LCEDA_SYSTEM_REQUEST_JSON){
    const receipt:Gate<SystemMatch[]>=JSON.parse(readFileSync(process.env.LCEDA_SYSTEM_LIBRARY_JSON,'utf8'))
    const actual:SystemConditions=JSON.parse(readFileSync(process.env.LCEDA_SYSTEM_REQUEST_JSON,'utf8'))
    test('真实查库回放按实际容差复算，明确区分用户锁定和模型建议，缺少必要器件不得生成',async()=>{
      assert(receipt.ok)
      for(const lock of [true,false]){
        const f=observe([choice],receipt),conditions=structuredClone(actual)
        if(lock){conditions.pullupOhm=10000;conditions.mode.i2c='I2C2'}
        else{delete conditions.pullupOhm;delete conditions.bootOhm}
        const before=structuredClone(conditions)
        const r=await f.run({...input,conditions})
        assert(r.ok,JSON.stringify(r.ok?null:r.issues));assert.deepEqual(conditions,before)
        const {request,decision,allocation,power}=r.value
        assert.equal(request.pullupOhm,lock?10000:4700);assert.equal(request.bootOhm,10000)
        assert.equal(decision.i2cSource,lock?'user':'model')
        assert.equal(decision.pullup.source,lock?'user':'E24')
        assert.equal(decision.boot.source,lock?'user':'E24')
        assert.equal(decision.pullup.tolerancePct,lock?0.05:0.5)
        assert.equal(decision.riseNs,0.8473*(request.pullupOhm*(1+decision.pullup.tolerancePct/100))*100/1000)
        assert.equal(decision.loadMa,power.budget.rails[0].loadMa)
        assert.equal(allocation.assignments.find(p=>p.kind==='I2C')?.instance,'I2C2')
        assert(r.warnings.some(w=>w.message.includes('BOOT0')))
        assert.equal(f.queries.length,1)
      }
      const f=observe([choice],{...receipt,value:receipt.value.slice(1)})
      assert(!(await f.run(input)).ok)
    })
  }
}
