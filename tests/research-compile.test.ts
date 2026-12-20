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
