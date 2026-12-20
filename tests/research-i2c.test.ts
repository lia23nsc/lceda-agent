import test from 'node:test'
import assert from 'node:assert/strict'
import {checkI2cSegment} from '../src/agents/research/i2c.ts'
import {checkPower} from '../src/agents/research/power.ts'
const n={id:'A',address:42,railMv:3300,riseNs:1000,sinkMa:3,lowMv:400}
const p={line:'SDA' as const,ohm:10000,tolerancePct:1,railMv:3300}
const pulls=[p,{...p,line:'SCL' as const}]
const r={capPf:100,external:pulls}
test('shared address or excessive sink current',()=>{
 assert(!checkI2cSegment(r,[n,{...n,id:'B'}],pulls).ok)
 const low=pulls.map(x=>({...x,ohm:1800}))
 assert(!checkI2cSegment({...r,external:low},[n],low).ok)
 assert(!checkI2cSegment({...r,external:null},[n],pulls).ok)
})
test('parallel tolerance envelope',()=>{
 const v=checkI2cSegment(r,[n],pulls)
 assert(v.ok)
 assert.equal(v.value.SDA.min,4950)
 assert.equal(v.value.SCL.max,5050)
 assert(!checkI2cSegment({...r,capPf:500},[n],pulls).ok)
})
test('missing bypass and voltage range',()=>{
 const d={ref:'U1',pin:'1',groundPin:'2',rail:'V',minMv:3000,maxMv:3600,bypassNf:100,count:1}
 const c={pins:{'U1.1':'V','U1.2':'GND'},caps:[{ref:'C1',rail:'V',ground:'GND',nf:100,ratedMv:6000}]}
 assert(!checkPower({V:5000},[d],c).ok)
 assert(!checkPower({V:3300},[d],{...c,caps:[]}).ok)
 assert(checkPower({V:3300},[d],c).ok)
})
