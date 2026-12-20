import test from 'node:test'
import assert from 'node:assert/strict'
import {compileProposal,bindActual,type Candidate} from '../src/agents/research/compile.ts'
const part=(id:string,labels:string[]):Candidate=>({id,query:id,purpose:'interface',identity:{manufacturer:'Demo',mpn:id,package:'P'},source:'test',
 pins:labels.map((label,i)=>({number:String(i+1),label,role:label,policy:'connect',evidenceIds:['e']}))})
test('new pin order requires a different assignment',()=>{
 const a=part('A',['TX','RX']),b=part('B',['RX','TX'])
 const context={candidates:[a,b],check:()=>({ok:true as const,value:true,warnings:[]})}
 const parts=[{ref:'J1',spec:'A',pins:{1:'TX',2:'RX'}},{ref:'J2',spec:'B',pins:{1:'TX',2:'RX'}}]
 assert(!compileProposal({parts},context).ok)
 parts[1].pins={1:'RX',2:'TX'}
 const r=compileProposal({parts},context)
 assert(r.ok)
 assert(!bindActual(r.value,[],[]).ok)
 assert(!compileProposal({parts,extra:1},context).ok)
})
import {compileSensor} from '../src/agents/research/compile.ts'
import {limits,sensor} from '../src/agents/sht40.ts'
test('reject incompatible pin order and excessive bus load',()=>{
 const parts=[{ref:'U1',spec:sensor.model,pins:{1:'SDA',2:'SCL',3:'VCC',4:'GND'}},
 {ref:'J1',spec:'HDR4',pins:{1:'VCC',2:'GND',3:'SCL',4:'SDA'}},
 ...['GND','SCL','SDA'].map((net,i)=>({ref:i?'R'+i:'C1',spec:i?'10k':'100nF',pins:{1:'VCC',2:net}}))]
 assert.throws(()=>compileSensor(parts,{...limits,capPf:500},sensor))
 assert.throws(()=>compileSensor(parts,limits,{...sensor,labels:{...sensor.labels,1:'SCL'}}))
 assert.equal(compileSensor(parts,limits,sensor).wiring.nets.length,4)
})
import {compileCan} from '../src/agents/research/compile.ts'
test('two CAN packages are data, changed package with stale wiring fails',()=>{
 const order=['TX','RX','H','L','VCC','GND']
 const request={boardMv:3300,logicMv:3300,bitRate:125000,controller:false,fd:false,isolated:false,protection:'none',position:'middle',termination:'none',impedanceOhm:120,allowedDeviationPct:5,onboardTerminationPresentElsewhere:false,startup:'normal'}
 const host={high:2700,low:400,max:3300,vih:2000,vil:800,limit:3600}
 const chip={...host,maxRate:1000000,minMv:3000,maxMv:3600,vio:null}
 const pins=Object.fromEntries(order.map((v,i)=>[i+1,v]))
 for(const labels of [order,[...order].reverse()]){
   const ctx={request,host,chip,candidates:[part('X',labels),part('Port',order),part('Cap',['passive','passive'])],
    port:order,startup:'normal',bypassNf:100,capacitors:{Cap:{nf:100,ratedMv:6000}},resistors:{}}
   const parts=[{ref:'U1',spec:'X',pins},{ref:'J1',spec:'Port',pins},{ref:'C1',spec:'Cap',pins:{1:'VCC',2:'GND'}}]
   if(labels!==order)assert(!compileCan({parts},ctx).ok)
   parts[0].pins=Object.fromEntries(labels.map((v,i)=>[i+1,v]))
   assert(compileCan({parts},ctx).ok)
   assert(!compileCan({parts:parts.slice(0,2)},ctx).ok)
 }
})
