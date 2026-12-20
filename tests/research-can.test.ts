import test from 'node:test'
import assert from 'node:assert/strict'
import {checkCanNode} from '../src/agents/research/can.ts'
const host={high:2700,low:400,max:3300,vih:2000,vil:800,limit:3600}
const chip={...host,maxRate:1000000,minMv:3000,maxMv:3600,vio:null}
const req={boardMv:3300,logicMv:3300,bitRate:125000,controller:false,fd:false,isolated:false,protection:'none',position:'end',termination:'fixed',impedanceOhm:120,allowedDeviationPct:5,onboardTerminationPresentElsewhere:false,startup:'normal'}
const c={txd:'TX',rxd:'RX',canh:'H',canl:'L',ground:'GND',startup:'normal',termination:[{a:'H',b:'L',ohm:120,tolerancePct:1}]}
test('both signal directions',()=>{
 assert(!checkCanNode(req,{...host,high:1800},chip,c).ok)
 assert(!checkCanNode(req,host,{...chip,max:5000},c).ok)
 assert(!checkCanNode(req,host,chip,{...c,canh:'L'}).ok)
})
test('end, existing termination and middle',()=>{
 assert(checkCanNode(req,host,chip,c).ok)
 for(const position of ['end','middle']){
   const r={...req,position,termination:'none',onboardTerminationPresentElsewhere:position==='end'}
   assert(checkCanNode(r,host,chip,{...c,termination:[]}).ok)
   assert(!checkCanNode(r,host,chip,c).ok)
 }
 for(const changes of [{fd:true},{bitRate:2000000},{position:'middle'},{startup:'standby'}])
   assert(!checkCanNode({...req,...changes},host,chip,c).ok)
})
