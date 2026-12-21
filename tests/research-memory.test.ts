import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Knowledge} from '../src/agents/research/knowledge.ts'
import {evaluateFilter,compileFilter} from '../src/agents/research/filter.ts'
test('cache rejects unverified, mismatched, expired and corrupted hits',()=>{
 let now=100
 const dir=mkdtempSync(join(tmpdir(),'knowledge-'))
 const db=new Knowledge(dir,()=>now)
 assert.equal(db.reuseFilter(),undefined)
 const hit={name:'X',lcsc:'C123'}
 assert.throws(()=>db.remember('X',hit,{...hit,libraryKind:'private',pads:2}))
 assert(!db.lookup('X'))
 db.remember('X',hit,{...hit,libraryKind:'official',pads:2})
 assert.deepEqual(db.lookup('X'),hit)
 assert(!db.lookup('x'))
 now+=8*86400000
 assert(!db.lookup('X'))
 now=100
 writeFileSync(join(dir,readdirSync(dir)[0]),'bad')
 assert(!db.lookup('X'))
})
test('unsupported reasons and incorrect numeric claims block',()=>{
 assert.throws(()=>evaluateFilter(10000,100,{noise:'lower'}))
 assert.throws(()=>evaluateFilter(10000,100,{cutoffHz:160,gain:1}))
 const v=evaluateFilter(10000,100,{cutoffHz:159.17,gain:0.99})
 assert(v.minHz<150&&v.maxHz>170)
})
test('reject a high pass or a floating return even if values are correct',()=>{
 const parts=[{ref:'J1',spec:'HDR2',pins:{1:'IN',2:'GND'}},{ref:'J2',spec:'HDR2',pins:{1:'OUT',2:'GND'}},
 {ref:'R1',spec:'10k',pins:{1:'IN',2:'OUT'}},{ref:'C1',spec:'100nF',pins:{1:'OUT',2:'GND'}}]
 const claims={cutoffHz:159.17,gain:0.99}
 assert.equal(compileFilter({parts,claims}).wiring.nets.length,3)
 parts[3].pins[2]='IN'
 assert.throws(()=>compileFilter({parts,claims}))
})
import {selectionReasons} from '../src/agents/research/reasons.ts'
test('supply comparison is derived, unsupported noise-margin text is quarantined',()=>{
 const input=[{mpn:'A',reading:{minV:1.8,maxV:5.5}},{mpn:'B',reading:{minV:2,maxV:5.5}}]
 const result=selectionReasons(input,'A',3.3,'noise margin higher')
 assert.equal(result.verified[0].lowerHeadroomV,1.5)
 assert.equal(result.comparisons[0].differenceMv,200)
 assert.equal(result.unverified,'noise margin higher')
 assert.throws(()=>selectionReasons(input,'B',1.9,'ok'))
 assert.throws(()=>selectionReasons([...input,input[0]],'A',3,'ok'))
})
test('pass marker alone cannot contribute knowledge',()=>{
 const dir=mkdtempSync(join(tmpdir(),'no-proof-'))
 const k=new Knowledge(dir)
 writeFileSync(join(dir,'pass.json'),'{}')
 writeFileSync(join(dir,'generated.json'),JSON.stringify({research:{rules:'rc-lowpass-v1'}}))
 assert.throws(()=>k.learn(dir))
 assert.deepEqual(k.experience('HDR2'),[])
})
