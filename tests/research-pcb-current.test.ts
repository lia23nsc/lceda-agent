import assert from 'node:assert/strict'
import test from 'node:test'
import {checkPcbCurrent,type CurrentLimits} from '../src/agents/research/pcb-current.ts'
import type {Datum} from '../src/agents/research/fact.ts'
import type {PowerBudget} from '../src/agents/research/power-tree.ts'
import {routeFixture} from './research-pcb-route-fixture.ts'

const result=await (await routeFixture()).run()
assert(result.ok)
const board=result.value,rail='VCC',evidenceIds=['power']
const budget:PowerBudget={regulators:[],caps:['C1'],branches:[],
  rails:[{ref:'J1',rail,loadMa:30,limitMa:50,remainingMa:20,minMv:3200,maxMv:3400,evidenceIds}],
  loads:[{ref:'U1',rail,loadMa:30,lowerHeadroomMv:1200,upperHeadroomMv:200,evidenceIds}]}
// Artificial qualification data for the fixture, never a factory default.
const d=(value:number,id='coupon'):Datum<number>=>({fact:{source:'rule',value},evidenceIds:[id]})
const limits:CurrentLimits={pcbUuid:board.placed.placement.snapshot.pcbUuid,
  index:new Map([['coupon','manufacturer'],['thermal','derived'],['operation','manufacturer']]),
  minCopperUm:d(30),widthLossPct:d(20),maxResistivityNanoOhmM:d(20,'thermal'),
  maxRiseC:d(10,'thermal'),minOperatingMv:d(2700,'operation'),maxDropMv:d(50,'thermal'),
  maxBoardMm:d(1.76),minBarrelUm:d(15),holeLossMm:d(0.08),minBarrelMa:d(200)}

test('Unverified process, unknown minimum plating and missing barrel-current limits cannot pass',()=>{
  for(const spec of [undefined,{...limits,pcbUuid:'another'},{...limits,index:new Map()},
    {...limits,minBarrelUm:{fact:{source:'unknown',value:null},evidenceIds:[]}} as CurrentLimits,
    {...limits,minBarrelMa:undefined},{...limits,minCopperUm:d(0)},
    {...limits,widthLossPct:d(100)},{...limits,holeLossMm:d(.31)},
    {...limits,maxResistivityNanoOhmM:d(NaN)}]){
    assert.equal(checkPcbCurrent(board,budget,spec).ok,false)
  }
})

test('Power checks reject edited copper, missing terminals, double counting and stale budgets',()=>{
  const edited=structuredClone(board)
  edited.lines[0].width++
  assert.equal(checkPcbCurrent(edited,budget,limits).ok,false)
  const [s]=budget.rails,[u]=budget.loads
  for(const b of [{...budget,rails:[s,s]},{...budget,rails:[{...s,ref:'U7'}]},
    {...budget,caps:[]},{...budget,branches:[{...u,ref:'J1.7',loadMa:0}]},
    {...budget,caps:['U1'],loads:[{...u,ref:'C1'}]},
    {...budget,loads:[{...u,ref:'J1'}]},{...budget,loads:[{...u,loadMa:20}]},
    {...budget,rails:[{...s,remainingMa:NaN}]},{...budget,branches:[{...u,loadMa:0}]},
    {...budget,rails:[{...s,limitMa:25,remainingMa:-5}]}])assert.equal(checkPcbCurrent(board,b,limits).ok,false)
})

test('Checks use rated supply current, both copper paths and the stricter operating voltage',()=>{
  for(const change of [{maxRiseC:d(.04)},{minBarrelMa:d(49)},{maxDropMv:d(1.7)},
    {minOperatingMv:d(3198.3)}]){
    const r=checkPcbCurrent(board,budget,{...limits,...change})
    assert(!r.ok);assert.equal(r.issues[0].code,'ELECTRICAL')
  }
  const b=structuredClone(budget);b.loads[0].lowerHeadroomMv=1
  assert.equal(checkPcbCurrent(board,b,limits).ok,false)
})

test('Known series model includes one via, both plated connector holes and distinct return width',()=>{
  const r=checkPcbCurrent(board,budget,limits)
  assert(r.ok,JSON.stringify(r))
  const a=r.value,close=(n:number,m:number)=>assert(Math.abs(n-m)<1e-9,`${n} vs ${m}`)
  assert.equal(a.vias,1);assert.equal(a.pth,2);assert.equal(a.loadMa,30);assert.equal(a.limitMa,50)
  close(a.traceOhm,.03005309041582063);close(a.barrelOhm,.004873770526136547)
  close(a.dropMv,1.7463430470978587);close(a.lossMw,.08731715235489294)
  close(a.riseC,.041700668325844625);close(a.traceMa,774.2808116792289)
  assert(r.warnings.some(w=>w.message.includes('瞬态')))
})
