import test from 'node:test'
import assert from 'node:assert/strict'
import {prepare,settle,reconcile,type Snapshot} from '../src/agents/research/execution.ts'
const snapshot:Snapshot={taskId:'t',revision:1,approval:'a',rules:'r',sources:'s',seq:1,stage:'PLACE',projectId:'p',sessionId:'s',schematicUuid:'sch',pageUuid:'page'}
test('lost receipt reconciles once without replay',()=>{
 const pending=prepare(snapshot,{stage:'PLACE',target:'U1',digest:'x'})
 assert.throws(()=>prepare(pending,{stage:'PLACE',target:'U1',digest:'x'}))
 assert.throws(()=>reconcile(pending,{...pending,receipt:null}))
 const receipt={...pending.pending!,done:false}
 const next=reconcile(pending,{...pending,receipt})
 assert.equal(next.seq,2)
 assert.deepEqual(settle(next,receipt),next)
 assert.throws(()=>reconcile(pending,{...pending,pageUuid:'other',receipt}))
 assert.throws(()=>prepare(snapshot,{stage:'WIRE',target:'wire',digest:'z'}))
})
import {checkPlacement,checkLibrary} from '../src/agents/research/execution.ts'
test('reject unverified device, extra pad, wrong official footprint',()=>{
 const part={ref:'R1',query:'C25804',purpose:'10k'}
 const response={designator:'R1',lcsc:'C25804',deviceName:'0603WAF1002T5E',componentId:'r',pins:[{number:'2',name:'2'},{number:'1',name:'1'}]}
 assert.throws(()=>checkPlacement(part,{...response,pins:[]}))
 assert.throws(()=>checkPlacement(part,{...response,deviceName:'similar'}))
 assert.throws(()=>checkLibrary([part],{details:[]}))
 checkPlacement(part,response)
})
