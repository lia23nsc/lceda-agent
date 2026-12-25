import assert from 'node:assert/strict'
import test from 'node:test'
import {routeFailure,routeRequest} from '../src/agents/research/pcb-stack-route-evidence.ts'
import {readStackRoutedPcb,verifyStackRoutedBoard} from '../src/agents/research/pcb-stack-route-run.ts'
import {prepareStackSignals,verifyStackSignalEvidence} from '../src/agents/research/pcb-stack-signal-evidence.ts'
import {stackRouteFixture} from './research-pcb-stack-route-fixture.ts'
import {signalGroupFixture} from './research-pcb-signal-groups-fixture.ts'

for(const count of [6,8] as const)test(`${count} 层缺少绑定分组证据时，路由入口在任一板写入前拒绝`,async()=>{
  const f=await stackRouteFixture(count),r=await f.run()
  assert(!r.ok);assert.equal(r.issues[0].path,'/pcb/stack/signals')
  assert.deepEqual(f.writes(),[]);assert.deepEqual(f.events.filter(e=>e.startsWith('intent-')),[])
})

test('六层和八层出现其他故障时，缺少分组证据仍优先阻断并保持零写入',async()=>{
  for(const count of [6,8] as const)for(const fault of ['heat','layer-heat','missing-power-cut']){
    const f=await stackRouteFixture(count)
    if(fault==='heat'||fault==='layer-heat')Object.assign(f.pads.find(p=>p.net==='VCC')!,{heatWelding:fault==='heat'?
      {connectionMethod:'Non-connected'}:{connectionMethod:'Direct-connected',layers:[{connectionMethod:'Non-connected'}]}})
    f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault);assert.equal(r.issues[0].path,'/pcb/stack/signals')
    assert.deepEqual(f.writes(),[],fault);assert.deepEqual(f.events.filter(e=>e.startsWith('intent-')),[],fault)
  }
})

test('六层和八层接受绑定到当前测试目标且按实际设计独立复核的分组证据，拒绝错绑并零写入',async()=>{
  for(const count of [6,8] as const){
    const f=await stackRouteFixture(count),system=signalGroupFixture({},'I2C2','VCC','GND')
    const prepared=prepareStackSignals(f.target.stack!,system);assert(prepared.ok)
    const evidence=prepared.value.evidence
    assert.deepEqual(evidence.target,f.target.stack!.target)
    assert(verifyStackSignalEvidence(f.target.stack!,system.design,evidence,['VCC']).ok)
    const boundTarget={...f.target,input:{...f.target.input,design:system.design}}
    assert.throws(()=>routeRequest(boundTarget,f.placed,{...f.options,signalEvidence:evidence}),
      (error:unknown)=>{
        const failure=routeFailure(error)
        return failure?.ok===false&&failure.issues[0].path==='/pcb/stack/signals'
      })

    f.options.signalEvidence={...evidence,target:{...evidence.target,projectId:'f'.repeat(32)}}
    assert(!verifyStackSignalEvidence(f.target.stack!,system.design,f.options.signalEvidence,['VCC']).ok)
    const r=await f.run()
    assert(!r.ok)
    assert.equal(r.issues[0].path,'/pcb/stack/signals')
    assert.deepEqual(f.writes(),[]);assert.deepEqual(f.events.filter(e=>e.startsWith('intent-')),[])
  }
})

test('四层布线在写入前锁定副本、物理层、布局、单端登记及空铜快照',async()=>{
  for(const fault of ['stack','team','session','placed','line','via','pair','log','supply','budget','race','race-erc','race-stack']){
    const f=await stackRouteFixture()
    if(fault==='stack')f.current.phys.pop()
    if(fault==='team')f.seed.team='other'
    if(fault==='session')f.io.sessionId='reopened'
    if(fault==='placed')f.pads[0].x++
    if(fault==='line')f.traces.push({...f.trace})
    if(fault==='via')f.vias.push({...f.via})
    if(fault==='pair')Object.assign(Reflect.get(f.eda,'pcb_Drc'),{getAllDifferentialPairs:()=>[{}]})
    if(fault==='supply')f.options.supplyNets=[]
    if(fault==='budget')f.options.maxDetourMil=81
    f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault);assert.deepEqual(f.writes(),[],fault)
  }
})

test('走线或过孔写入不明、板层改变、供电线变窄均停机，不重放也不铺铜',async()=>{
  for(const fault of ['throw','switched','duplicate','narrow','collision','blind','stack-after-via','race-pour','log-pour']){
    const f=await stackRouteFixture();f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault)
    const writes=f.writes();assert(writes.length&&!writes.includes('pour')&&!writes.includes('save'),fault)
    if(['throw','switched','collision','stack-after-via'].includes(fault))assert.equal(writes.length,1,fault)
    f.state.fault='';assert(!(await f.run()).ok);assert.deepEqual(f.writes(),writes)
  }
})

test('内层铺铜回执、实际反焊盘、详细 DRC、飞线、落盘及保存后读回均需成立',async()=>{
  for(const fault of ['unknown-pour','pour-id','stale','empty','missing-cut','wrong-layer','broken','log-save','race-save',
    'drc','detailed','more','cursor','total','rat','failed','save-switch','lost','after-drc','after-rat','lost-fill']){
    const f=await stackRouteFixture();f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault)
    assert.equal(f.writes().filter(e=>e==='save').length,['failed','save-switch','lost','after-drc','after-rat','lost-fill'].includes(fault)?1:0,fault)
    if(fault==='unknown-pour')assert.equal(f.writes().filter(e=>e==='pour').length,1)
  }
})

test('核准后的四层按物理内层铺地、统一保存，重开只读并可由归档独立复算',async()=>{
  const f=await stackRouteFixture(),r=await f.run();assert(r.ok,JSON.stringify(r))
  const {observed,reading,report}=r.value
  assert.deepEqual(report.planes.map(p=>p.layer),[15,16]);assert.equal(reading.sessionId,'route')
  assert.equal(observed.stitches.length,1);assert.equal(observed.vias.length,1)
  assert.deepEqual(observed.vias[0].copperSpan,[1,15,16,2])
  assert.deepEqual(f.writes(),['via','via',...observed.lines.map(()=>'line'),'pour','pour','rebuild','save'])
  for(const [intent,write] of [['intent-stack-route','via'],['intent-stack-pour','pour'],['intent-stack-save','save']])
    assert(f.events.indexOf(intent)>=0&&f.events.indexOf(intent)<f.events.indexOf(write))
  for(const k of ['drc','rat','detailed'])assert(f.events.indexOf(k)>=0&&f.events.indexOf(k)<f.events.indexOf('save')&&f.events.lastIndexOf(k)>f.events.indexOf('save'))
  f.events.length=0
  const check=await f.reopen(r.value);assert(check.ok,JSON.stringify(check));assert.equal(check.value.reading.sessionId,'verify')
  assert(verifyStackRoutedBoard(f.target,JSON.parse(JSON.stringify(check.value))).ok)
  assert.deepEqual(f.writes(),[]);assert(!(await f.run()).ok);assert.deepEqual(f.writes(),[])
})

test('重开重新比对物理层、孔与线身份、原理图、实填、读回 DRC 和飞线',async()=>{
  const f=await stackRouteFixture(),r=await f.run();assert(r.ok,JSON.stringify(r));f.events.length=0
  for(const k of ['drc','ratlines','complete','physical']){
    const read=async(code:string)=>{
      const x=await f.read(code)
      if(code.includes('getRatlines()'))Reflect.deleteProperty(x,k)
      return x
    }
    assert(!(await readStackRoutedPcb(f.target,r.value,{read,sessionId:'next'})).ok,k)
  }
  for(const fault of ['drc','rat','detailed','erc']){
    f.state.fault=fault;assert(!(await f.reopen(r.value)).ok,fault)
  }
  f.state.fault=''
  for(const [o,k,v] of [[f.traces[0],'primitiveId','other'],[f.vias[0],'designRuleBlindViaName','1-2'],[f.vias[1],'viaType',1],
    [f.poured[0].pourFills[0],'id','other'],[f.pads[0],'net','other'],[f.current.stack,'count',2]] as const){
    const old=Reflect.get(o,k);Reflect.set(o,k,v);assert(!(await f.reopen(r.value)).ok,k);Reflect.set(o,k,old)
  }
  assert.deepEqual(f.writes(),[])
})

test('重开允许 SDK 线段反向及浮点噪声，保存后的实际线段身份须逐段冻结',async()=>{
  const f=await stackRouteFixture(),r=await f.run();assert(r.ok,JSON.stringify(r));f.events.length=0
  const [a,b]=f.traces
  Object.assign(a,{startX:a.endX+1e-13,startY:a.endY,endX:a.startX,endY:a.startY})
  f.vias[0].x+=1e-13
  const check=await f.reopen(r.value);assert(check.ok,JSON.stringify(check))
  assert(verifyStackRoutedBoard(f.target,check.value).ok)
  a.startX+=2e-12;assert(!(await f.reopen(r.value)).ok);a.startX-=2e-12
  ;[a.primitiveId,b.primitiveId]=[b.primitiveId,a.primitiveId]
  assert(!(await f.reopen(r.value)).ok);assert.deepEqual(f.writes(),[])
})

test('归档被替换时不得只信保存状态或已有回流报告',async()=>{
  const f=await stackRouteFixture(),r=await f.run();assert(r.ok,JSON.stringify(r))
  for(const fault of ['plan','input','identity','stack','pad','line','id','via','report','drc','complete','ratlines']){
    const b=structuredClone(r.value)
    if(fault==='plan')b.plan.rules.clearanceMil++
    if(fault==='input')b.input.supplyNets=[]
    if(fault==='identity')b.reading.projectId='e'.repeat(32)
    if(fault==='stack')b.reading.phys.pop()
    if(fault==='pad')b.placed.placement.snapshot.parts[0].pads[0].x++
    if(fault==='line')b.observed.lines[0].id='other'
    if(fault==='id')b.ids.lineIds[0]='other'
    if(fault==='via')b.observed.vias[0].copperSpan.pop()
    if(fault==='report')b.report.returns=[]
    if(['drc','complete','ratlines'].includes(fault))Reflect.deleteProperty(b,fault)
    assert(!verifyStackRoutedBoard(f.target,b).ok,fault)
  }
})
