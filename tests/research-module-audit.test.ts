import assert from 'node:assert/strict'
import test from 'node:test'
import {chooseModulePart,type ReviewedPart} from '../src/agents/research/module-selection.ts'
import {auditDecision} from '../src/agents/research/module-audit.ts'
import {digestPlan} from '../src/agents/research/run.ts'
const queries=['X-R','Y-R'].map(mpn=>({manufacturer:'Demo',mpn,package:'P',family:mpn[0]!}))
const set={version:1 as const,architectureSha256:'b'.repeat(64),requirementsSha256:'a'.repeat(64),origin:'catalog' as const,
  nodeId:'light',locked:false,queries}
const req={minMv:3100,maxMv:3400,limitMa:2,now:50,lock:null,preferred:null,package:'P',requiredPins:['SDA'],
  limits:{lowMaxMv:{relation:'le' as const,limit:400,unit:'mV'}},features:{address:'0x41',bypass:'100nF'}}
function part(i:number):ReviewedPart{
  const {manufacturer,mpn,package:pkg}=queries[i]!,identity={manufacturer,mpn,package:pkg}
  const datum=<T>(value:T,key:string)=>({fact:{value,source:'rule' as const},evidenceIds:[mpn+key]})
  const limits=Object.fromEntries(Object.entries({vccOperatingMinMv:i?2600:3000,vccOperatingMaxMv:3600,
    currentOperatingMaxMa:1,lowMaxMv:300}).map(([k,v])=>[k,datum(v,k)]))
  const requirements=Object.fromEntries(Object.entries(req.features).map(([k,v])=>[k,datum(v,k)]))
  const evidence=[...Object.keys(limits),...Object.keys(requirements),'pins/1'].map(field=>({id:mpn+field,kind:'manufacturer' as const,
    field,raw:field,unit:null,documentId:mpn,page:1,locator:'row',conditions:['active'],inputs:[]}))
  return {device:{version:1,identity,pins:[{number:'1',label:'SDA',role:'io',policy:'connect',evidenceIds:[mpn+'pins/1']}],
    limits,requirements,evidence,documentIds:[mpn]},library:{...identity,lcsc:'C1',libraryUuid:'l',deviceUuid:'d',symbolUuid:'s',
    footprintUuid:'f',pads:1,pins:[{number:'1',name:'SDA'}]},documents:[{id:mpn,identity,sourceUrl:'https://demo.invalid',
      finalUrl:'https://demo.invalid',revision:'1',sha256:'1'.repeat(64),fetchedAt:'2025-01-01',bytes:1,parserVersion:'1'}],
    requirementsSha256:set.requirementsSha256,checkedAtMs:1,expiresAtMs:100}
}
test('按最小裕量确定性选型，独立复查候选、事实与理由',()=>{
  const parts=[part(0),part(1)],r=chooseModulePart(set,parts,req)
  assert(r.ok)
  assert.equal(r.value.selectedId,'Y-R')
  assert.deepEqual(chooseModulePart(set,[...parts].reverse(),req),r)
  const source={set,parts,sha256:digestPlan({set,parts,req})}
  assert(auditDecision(r.value,req,source).ok)
  for(const patch of [{selectedId:'X-R',reasons:[]},{alternatives:r.value.alternatives.slice(1)},
    {reasons:r.value.reasons.map(v=>({...v,unit:'V'}))},{reasons:r.value.reasons.map(v=>({...v,observed:99}))}])
    assert(!auditDecision({...r.value,...patch},req,source).ok)
  assert(!chooseModulePart(set,parts,{...req,features:{vccOperatingMinMv:'bad'}}).ok)
  assert(!chooseModulePart(set,parts,{...req,limits:{lowMaxMv:{relation:'le',limit:400,unit:'µA'}}}).ok)
  const other=chooseModulePart(set,parts,{...req,preferred:'X-R'})
  assert(other.ok&&!auditDecision(other.value,req,source).ok)
  parts[0]!.device.pins[0]!.label='SCL'
  assert(!auditDecision(r.value,req,source).ok)
  assert(!chooseModulePart(set,parts,{...req,maxMv:3700}).ok)
})
