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
