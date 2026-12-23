import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {currentBasis,currentReceipt,verifyPcbCurrent,type CurrentReview} from '../src/agents/research/pcb-current-source.ts'
import type {PowerBudget} from '../src/agents/research/power-tree.ts'
import {routeFixture} from './research-pcb-route-fixture.ts'

const result=await (await routeFixture()).run()
assert(result.ok)
const board=result.value,rail='VCC',evidenceIds=['power']
const budget:PowerBudget={regulators:[],caps:['C1'],branches:[],
  rails:[{ref:'J1',rail,loadMa:30,limitMa:50,remainingMa:20,minMv:3200,maxMv:3400,evidenceIds}],
  loads:[{ref:'U1',rail,loadMa:30,lowerHeadroomMv:1200,upperHeadroomMv:200,evidenceIds}]}
const basis=currentBasis(board,budget)
assert(basis.ok)
const {pcbUuid,jobSha256}=basis.value

// Synthetic coupon only. Deliberately separate the approved manifest, process sheet and design notes.
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
const factory=Buffer.from('test qualification: both via and PTH, 15 um minimum, continuous 200 mA'),
  notes=Buffer.from('test conditions: 2.7 V, 10 C rise, 20 nOhm m hot, 50 mV allocation')
const sources=new Map([factory,notes].map(b=>[hash(b),b]))
const bound=(value:number,kind:string,src=factory)=>({value,kind,sha256:hash(src),locator:'§1'})
const limits={minCopperUm:bound(30,'minimum'),widthLossPct:bound(20,'maximum'),
  maxResistivityNanoOhmM:bound(20,'hot-maximum',notes),maxRiseC:bound(10,'allocated',notes),
  minOperatingMv:bound(2700,'operating-floor',notes),maxDropMv:bound(50,'allocated',notes),
  maxBoardMm:bound(1.76,'maximum'),minBarrelUm:bound(15,'minimum'),holeLossMm:bound(.08,'maximum'),
  minBarrelMa:bound(200,'continuous-minimum')}
const manifest={version:1,pcbUuid,jobSha256,process:'test coupon A',barrels:'via+pth',limits}
function approve(data:unknown=manifest):CurrentReview{
  const document=Buffer.from(JSON.stringify(data))
  return {document,approvedSha256:hash(document),sources}
}

test('A budget and DRC alone never certify the trace or hole process',()=>{
  const r=verifyPcbCurrent(board,budget)
  assert(!r.ok);assert.equal(r.issues[0].code,'SOURCE_UNVERIFIED')
  const approved=approve()
  for(const review of [{...approved,approvedSha256:'0'.repeat(64)},
    {...approved,document:approve({...manifest,process:'another'}).document},
    {...approved,sources:new Map([[hash(factory),factory]])},
    {...approved,sources:new Map(sources).set(hash(factory),notes)}]){
    assert.equal(verifyPcbCurrent(board,budget,review).ok,false)
  }
})

test('Missing or inconsistent budgets never produce nominal dimensions or a qualified DC estimate',()=>{
  for(const input of [undefined,{...budget,caps:[]}]){
    const r=currentReceipt(board,input,approve())
    assert.equal(r.basis,null);assert(!r.estimate.ok)
    assert.equal(r.summary.status,'UNVERIFIED')
    assert.equal(r.summary.issues[0].code,'PCB_CURRENT_UNVERIFIED')
  }
})

test('Current summaries distinguish unreviewed, failed and estimated results without exposing raw evidence',()=>{
  const rejected=approve({...manifest,limits:{...limits,minBarrelMa:bound(49,'continuous-minimum')}})
  for(const [review,status,code] of [[undefined,'UNVERIFIED','SOURCE_UNVERIFIED'],[rejected,'FAILED','ELECTRICAL'],
    [approve(),'DC_ESTIMATE','PCB_DC_ESTIMATE']] as const){
    const r=currentReceipt(board,budget,review)
    assert.deepEqual(r.basis,basis.ok?basis.value:null);assert.deepEqual(r.estimate,verifyPcbCurrent(board,budget,review))
    assert.equal(r.summary.status,status);assert.equal(r.summary.issues[0].code,code)
    assert.doesNotMatch(JSON.stringify(r.summary),/pcbUuid|jobSha256|evidenceIds|budget|sha256|document|sources/)
  }
})

test('Average plating, pulse rating, PTH-only control and ambiguous or unlocated bounds fail',()=>{
  for(const doc of [{...manifest,barrels:'pth'},{...manifest,version:2},{...manifest,process:''},
    {...manifest,pcbUuid:'wrong'},{...manifest,jobSha256:'0'.repeat(64)},{...manifest,extra:0},
    ...[{minBarrelUm:bound(18,'average')},{minBarrelMa:bound(200,'pulse')},{holeLossMm:undefined},
      {minCopperUm:bound(35,'nominal')},{widthLossPct:{...limits.widthLossPct,locator:' '}},
      {maxDropMv:{...limits.maxDropMv,value:'50'}},{minOperatingMv:bound(1900,'operating-floor',notes)},
      {maxDropMv:bound(600,'allocated',notes)}].map(change=>({...manifest,limits:{...limits,...change}}))]){
    assert.equal(verifyPcbCurrent(board,budget,approve(doc)).ok,false)
  }
  const duplicate=Buffer.from(JSON.stringify(manifest).replace('"version":1','"version":2,"version":1'))
  assert.equal(verifyPcbCurrent(board,budget,{...approve(),document:duplicate,approvedSha256:hash(duplicate)}).ok,false)
})

test('Original project, routing identities, terminal loads and evidence all bind the approved job',()=>{
  for(const key of ['pcbUuid','projectId','schematicUuid'] as const){
    const swapped=structuredClone(board)
    swapped.placed.placement.snapshot[key]='swapped'
    assert.equal(currentBasis(swapped,budget).ok,false)
    swapped.placed.request.snapshot[key]='swapped'
    assert.equal(verifyPcbCurrent(swapped,budget,approve()).ok,false)
  }
  const moved=structuredClone(board)
  moved.lines[0].id='equivalent-but-replaced'
  assert.equal(verifyPcbCurrent(moved,budget,approve()).ok,false)
  moved.lines[0].x1++
  assert.equal(currentBasis(moved,budget).ok,false)
  const another=structuredClone(budget)
  another.rails[0].limitMa++;another.rails[0].remainingMa++
  assert.equal(verifyPcbCurrent(board,another,approve()).ok,false)
  const replaced=structuredClone(budget)
  replaced.rails[0].evidenceIds=replaced.loads[0].evidenceIds=['another']
  assert.equal(verifyPcbCurrent(board,replaced,approve()).ok,false)
})

test('Loop dimensions and supply margin are available without assuming copper properties',()=>{
  assert(basis.ok)
  const {traceMm,traceSquares,minWidthMil,vias,pth,minViaDrillMm,minPthDrillMm,remainingMa,loadHeadroomMv}=basis.value
  const supply=212.78174593052023,ground=177.42640687119285
  assert(Math.abs(traceMm-(supply+ground)*.0254)<1e-9)
  assert(Math.abs(traceSquares-(supply/10+ground/12))<1e-9)
  assert.deepEqual([minWidthMil,vias,pth,minViaDrillMm,minPthDrillMm,remainingMa,loadHeadroomMv],
    [10,1,2,12*.0254,36*.0254,20,1200])
  assert.match(jobSha256,/^[0-9a-f]{64}$/)
})

test('Verified source bounds preserve electrical failures and traceable DC estimate warnings',()=>{
  const fail=verifyPcbCurrent(board,budget,approve({...manifest,limits:{...limits,minBarrelMa:bound(49,'continuous-minimum')}}))
  assert(!fail.ok);assert.equal(fail.issues[0].code,'ELECTRICAL')
  const approved=approve(),r=verifyPcbCurrent(board,budget,approved)
  assert(r.ok,JSON.stringify(r))
  assert.equal(r.value.reviewSha256,approved.approvedSha256)
  assert.equal(r.value.jobSha256,jobSha256);assert.equal(r.value.pcbUuid,pcbUuid)
  assert(Math.abs(r.value.dropMv-1.7463430470978587)<1e-9)
  for(const sha of sources.keys())assert(r.value.evidenceIds.some(id=>id.includes(sha)))
  assert(r.warnings.some(w=>w.code==='PCB_DC_ESTIMATE'))
})
