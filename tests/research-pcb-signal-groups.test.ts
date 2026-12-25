import assert from 'node:assert/strict'
import test from 'node:test'
import type {PinAllocation} from '../src/agents/research/pin-resources.ts'
import {planSignalGroups,verifySignalGroups} from '../src/agents/research/pcb-signal-groups.ts'
import {signalGroupFixture as example} from './research-pcb-signal-groups-fixture.ts'

test('重编译后网表仍合法时，传感器、上拉、下拉、复位、调试和供电口错接均阻断',()=>{
  const errors:Record<string,string>[]=[{'U6.1':'BUS_A','U6.2':'BUS_B'},{'R4.1':'RETURN'},{'R6.1':'VIN'},
    {'C8.2':'VIN'},{'J6.1':'WIRE_A','J6.3':'WIRE_B'},{'J9.1':'VIN','J9.2':'RETURN'},{'U6.3':'RETURN','U6.4':'VIN'},
    {'J2.1':'VIN'},{'C7.2':'BUS_B'},{'U7.1':'CANH','U6.2':'CANH','R4.2':'CANH'}]
  for(const edit of errors)assert(!planSignalGroups(example(edit)).ok,JSON.stringify(edit))
})

test('不能用改过的分配、错误复用证据、错供电定义或不同的编译结果生成分组',()=>{
  const edits:((x:ReturnType<typeof example>)=>unknown)[]=[x=>x.design.compiled.rules=[],x=>x.allocation.part.pins['1']='BUS_B',
    x=>x.allocation.candidate.source='different',x=>x.evidence.pop(),x=>x.evidence.push(x.evidence[0]),
    x=>x.evidence.find(e=>e.field==='I2C2/SDA')!.locator='Table 5 PX4',x=>x.power.budget.rails[0].rail='BUS_A',
    x=>x.power.budget.rails[0].ref='J2',x=>x.power.budget.loads[0].rail='BUS_B',x=>x.request.ports.debug.reverse(),
    x=>x.request.pullupOhm=10000,x=>x.request.supply.maxMv=3500,x=>x.design.compiled.wiring.nets[0].pins.pop()]
  for(const edit of edits){const x=example();edit(x);assert(!planSignalGroups(x).ok,String(edit))}
  for(const edit of [(a:PinAllocation)=>a.assignments.pop(),(a:PinAllocation)=>a.assignments.push(a.assignments[0]),
    (a:PinAllocation)=>a.assignments[1].pins={SCL:'2',SDA:'1'},(a:PinAllocation)=>a.assignments[1].instance='I2C1',
    (a:PinAllocation)=>a.assignments[0].evidenceIds.pop(),(a:PinAllocation)=>a.assignments[1].group='OTHER']){
    const x=example();edit(x.allocation);x.design.compiled.rules=x.allocation.assignments
    assert(!planSignalGroups(x).ok,String(edit))
  }
})

test('两种实例按分配和物理对端识别，八网脚位完整，重开后篡改或漏项拒绝',()=>{
  for(const bus of ['I2C1','I2C2'] as const){
    const x=example({},bus),before=structuredClone(x),r=planSignalGroups(x)
    assert(r.ok,JSON.stringify(r.ok?null:r.issues))
    const {groups,supplyNets,ground}=r.value
    assert.deepEqual(supplyNets,['VIN']);assert.equal(ground,'RETURN');assert.deepEqual(x,before)
    assert.deepEqual(groups.map(g=>g.kind),['I2C','SWD','RESET','BOOT','POWER','GROUND'])
    assert.equal(groups[0].instance,bus)
    assert.deepEqual(groups[0].signals[0],{role:'SCL',net:'BUS_A',pins:['R4.2','U6.2','U7.1']})
    assert.deepEqual(groups.flatMap(g=>g.signals.map(s=>s.net)),['BUS_A','BUS_B','WIRE_A','WIRE_B','RST','MODE','VIN','RETURN'])
    assert.deepEqual(groups.flatMap(g=>g.signals.flatMap(s=>s.pins)).sort(),x.design.compiled.wiring.nets.flatMap(n=>n.pins).sort())
    assert(verifySignalGroups(before,JSON.parse(JSON.stringify(r.value))).ok)
    assert(!verifySignalGroups(before,{...r.value,extra:true}).ok)
    assert(!verifySignalGroups(before,{...r.value,groups:groups.slice(1)}).ok)
    groups[1].signals[0].pins.reverse();assert(!verifySignalGroups(before,r.value).ok)
  }
})
