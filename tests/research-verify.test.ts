import test from 'node:test'
import assert from 'node:assert/strict'
import {verifyFixture} from '../src/agents/research/verify.ts'
function sample(){
 const nets=[{name:'H',pins:['U1.1','J1.1']},{name:'L',pins:['J1.2','U1.2']}]
 const parts=['A','B']
 return {mode:'fixture',input:{nets,parts,taskId:'t',revision:1},stage:'REOPEN',
 records:['PROJECT','SELECT','PLACE','WIRE','REVIEW','CLOSE','REOPEN','CLOSE'].map((stage,i)=>({stage,result:{
 project:'p',session:i>5?'b':'a',errors:0,closed:true,nets,saved:true,parts}}))}
}
const reference={taskId:'t',revision:1,roles:{'U1.1':'H','J1.1':'H','U1.2':'L','J1.2':'L'}}
test('matching but reversed receipts rejected by independent roles',()=>{
 const s=sample()
 s.input.nets[0].pins[1]='J1.2'
 s.input.nets[1].pins[0]='J1.1'
 assert.throws(()=>verifyFixture(s,reference))
})
test('missing close and wrong task fail',()=>{
 const s=sample()
 assert.equal(verifyFixture(s,reference).mode,'fixture')
 assert.throws(()=>verifyFixture(s,{...reference,taskId:'other'}))
 s.records.pop()
 assert.throws(()=>verifyFixture(s,reference))
})
