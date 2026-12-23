import assert from 'node:assert/strict'
import test from 'node:test'
import {readRoutedPcb,routePcb,type Measurement} from '../src/agents/research/pcb-route-run.ts'
import {routeFixture} from './research-pcb-route-fixture.ts'

type Fixture=Awaited<ReturnType<typeof routeFixture>>
function afterCreate(f:Fixture,edit:()=>void){
  let changed=false
  Object.assign(f.eda.pcb_PrimitiveLine,{getAll:()=>{
    if(!changed&&f.traces.length){changed=true;edit()}
    return f.traces
  }})
}

test('仅首次允许 SDK 反向并重编号，原始回执不变，保存与重开锁定实测 ID',async()=>{
  const f=await routeFixture(),records=new Map<string,unknown>()
  afterCreate(f,()=>{
    const l=f.traces[0]
    Object.assign(l,{primitiveId:'sdk',startX:l.endX+2e-13,startY:l.endY,endX:l.startX,endY:l.startY})
    f.traces.reverse()
  })
  const r=await routePcb(f.target,f.placed,f.rules,{read:f.read,record:(name,data)=>{f.record(name,data);records.set(name,data)}})
  assert(r.ok,JSON.stringify(r))
  const raw=records.get('pcb-routed') as {lineIds:string[],data:Measurement}
  assert.equal(raw.lineIds[0],'l0')
  const sdk=raw.data.copper.lines.find(l=>l.id==='sdk')!
  assert.equal(sdk.x1,f.traces.at(-1)!.startX);assert.notEqual(sdk.x1,r.value.route.lines[0].x2)
  assert.deepEqual(r.value.lines[0],{...r.value.route.lines[0],id:'sdk'})
  assert.deepEqual((records.get('intent-pcb-route-save') as {lineIds:string[]}).lineIds,r.value.lines.map(l=>l.id))
  f.events.length=0;f.traces.reverse()
  assert.deepEqual(await f.check(r.value),r)
  f.traces[0].primitiveId='l0';assert(!(await f.check(r.value)).ok)
  f.traces[0].primitiveId=f.traces[1].primitiveId;f.traces[1].primitiveId='sdk'
  assert(!(await f.check(r.value)).ok);assert.deepEqual(f.writes(),[])
})

test('首次回读仍须一一匹配实际线段、过孔和全板唯一图元，不符即禁止保存',async()=>{
  for(const fault of ['missing','extra','copy','duplicate','blank','outline','pad','via','via-id','layer','net','width','drift','nan']){
    const f=await routeFixture()
    afterCreate(f,()=>{
      const [l,b]=f.traces;l.primitiveId='sdk'
      if(fault==='missing')f.traces.pop()
      if(fault==='extra')f.traces.push({...b,primitiveId:'more'})
      if(fault==='copy')Object.assign(l,{...b,primitiveId:'sdk'})
      if(fault==='duplicate')l.primitiveId=b.primitiveId
      if(fault==='blank')l.primitiveId=' '
      if(fault==='outline')l.primitiveId=f.placed.outline.id
      if(fault==='pad')l.primitiveId=f.placed.placement.snapshot.parts[0].pads[0].id
      if(fault==='via')l.primitiveId=f.vias[0].primitiveId
      if(fault==='via-id')f.vias[0].primitiveId='changed'
      if(fault==='layer')l.layer=3-l.layer
      if(fault==='net')l.net=l.net==='GND'?'VCC':'GND'
      if(fault==='width')l.lineWidth+=2e-13
      if(fault==='drift')l.endX+=2e-12
      if(fault==='nan')l.endX=NaN
    })
    const r=await f.run();assert(!r.ok,fault)
    assert(f.events.includes('pcb-routed')&&!f.events.includes('intent-pcb-route-save')&&!f.writes().includes('save'),fault)
  }
})

test('转板身份、放置、层数、空铜或写前记录失效时不创建线孔',async()=>{
  for(const fault of ['uid','project','board','outline','layer','moved','label','via','line','log','race','race-erc']){
    const f=await routeFixture();f.state.fault=fault
    if(fault==='uid')f.schematic[0].uniqueId=f.components[0].uniqueId='changed'
    if(fault==='project')f.state.project='wrong'
    if(fault==='board')f.state.pcb='wrong'
    if(fault==='outline')f.lines[0].polygon.getSource().pop()
    if(fault==='layer')f.state.count=4
    if(fault==='moved')f.pads[0].x++
    if(fault==='label')f.attrs[0].value='J1'
    if(fault==='via')f.vias.push({...f.via})
    if(fault==='line')f.traces.push({...f.trace})
    const r=await f.run();assert(!r.ok,fault);assert.deepEqual(f.writes(),[],fault)
    assert.doesNotMatch(JSON.stringify(r),/private/)
  }
})

test('下发回执中断或工程变化后立即停止，禁止不确定重放',async()=>{
  for(const fault of ['throw','switched','missing','collision','duplicate','trimmed','narrow','extra','save-race','save-erc']){
    const f=await routeFixture();f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault);assert.doesNotMatch(JSON.stringify(r),/private/)
    const writes=f.writes();assert(writes.length&&!writes.includes('save'),fault)
    if(['throw','switched','missing','collision'].includes(fault))assert.equal(writes.length,1,fault)
    f.state.fault='';assert(!(await f.run()).ok);assert.deepEqual(f.writes(),writes)
  }
})

test('DRC、飞线分页和保存后的铜证据缺失或冲突均不得交付',async()=>{
  for(const fault of ['drc','drc-number','drc-throw','rat','cursor','more','total','unknown','failed','save-switch','lost','after-drc','after-rat']){
    const f=await routeFixture();f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault);assert.doesNotMatch(JSON.stringify(r),/private/)
    const saves=f.events.filter(e=>e==='save').length
    assert.equal(saves,['failed','save-switch','lost','after-drc','after-rat'].includes(fault)?1:0,fault)
  }
})

test('重开时独立复核板框、实际铜网、图元、DRC 和飞线，绝不写入',async()=>{
  const f=await routeFixture(),result=await f.run();assert(result.ok,JSON.stringify(result))
  f.events.length=0;f.traces.reverse();f.state.active='a'
  assert.deepEqual(await f.check(result.value),result)
  for(const fault of ['swapped','width','end','net','layer','id','drop','extra','via','blind','hole','type','missing','pour','label','pad','erc','drc','rat','wrong']){
    const original=structuredClone(f.traces),vias=structuredClone(f.vias)
    f.state.fault=fault
    if(fault==='swapped')[f.traces[0].primitiveId,f.traces[1].primitiveId]=[f.traces[1].primitiveId,f.traces[0].primitiveId]
    if(fault==='width')f.traces[0].lineWidth--
    if(fault==='end')f.traces[0].endX++
    if(fault==='net')f.traces[0].net='other'
    if(fault==='layer')f.traces[0].layer=15
    if(fault==='id')f.traces[0].primitiveId='other'
    if(fault==='drop')f.traces.pop()
    if(fault==='extra')f.traces.push({...f.trace})
    if(fault==='via')f.vias.push({...f.via})
    if(fault==='blind')f.vias[0].designRuleBlindViaName='1-2'
    if(fault==='type')f.vias[0].viaType=1
    if(fault==='hole')f.vias[0].holeDiameter--
    if(fault==='missing')Reflect.deleteProperty(f.vias[0],'designRuleBlindViaName')
    if(fault==='label')f.attrs[0].value='J1'
    if(fault==='pad')f.pads[0].x++
    if(fault==='wrong')f.state.pcb='other'
    assert(!(await f.check(result.value)).ok,fault);assert.deepEqual(f.writes(),[])
    f.state.pcb='pcb';f.attrs[0].value='C1';if(fault==='pad')f.pads[0].x--
    f.traces.splice(0,f.traces.length,...original);f.vias.splice(0,f.vias.length,...vias)
  }
})

test('一轮下发后官方严格 DRC 和完整空飞线至少各两次，实际线孔与计划逐项复核',async()=>{
  const f=await routeFixture(),r=await f.run();assert(r.ok,JSON.stringify(r))
  assert(r.value.vias.length&&r.value.lines.some(l=>l.layer===2))
  assert.deepEqual(f.writes(),[...r.value.vias.map(()=>'via'),...r.value.lines.map(()=>'line'),'save'])
  assert(f.events.includes('intent-pcb-route')&&f.events.indexOf('intent-pcb-route')<f.events.indexOf('line'))
  assert(f.events.includes('intent-pcb-route-save')&&f.events.indexOf('intent-pcb-route-save')<f.events.indexOf('save'))
  assert.equal(r.value.drc,true);assert.equal(r.value.ratlines,0)
  for(const key of ['drc','rat'])assert(f.events.indexOf(key)>=0&&f.events.indexOf(key)<f.events.indexOf('save')&&f.events.lastIndexOf(key)>f.events.indexOf('save'))
  f.events.length=0;assert(!(await f.run()).ok);assert.deepEqual(f.writes(),[])
})

test('重开回执丢失 DRC 或飞线值不能用原有结论替代',async()=>{
  const f=await routeFixture(),r=await f.run();assert(r.ok)
  f.events.length=0
  for(const key of ['drc','ratlines']){
    const partial=async(code:string)=>{
      const value=await f.read(code)
      if(code.includes('getRatlines()'))Reflect.deleteProperty(value,key)
      return value
    }
    assert(!(await readRoutedPcb(f.target,r.value,partial)).ok,key)
    assert.deepEqual(f.writes(),[])
  }
})
