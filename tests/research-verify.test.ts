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
import {auditSensor} from '../src/agents/research/verify.ts'
test('independent pin and pullup audit catches synchronized changes',()=>{
 const parts=[{ref:'U1',spec:'SHT40-AD1B-R3',pins:{1:'SDA',2:'SCL',3:'VCC',4:'GND'}},
 {ref:'J1',spec:'HDR4',pins:{1:'VCC',2:'GND',3:'SCL',4:'SDA'}},
 ...['GND','SCL','SDA'].map((net,i)=>({ref:i?'R'+i:'C1',spec:i?'10k':'100nF',pins:{1:'VCC',2:net}}))]
 const limits={volts:3.3,capPf:100,riseNs:1000,sinkMa:3,lowV:0.4}
 assert.throws(()=>auditSensor(parts,{...limits,capPf:400}))
 assert.equal(auditSensor(parts,limits).length,4)
 parts[1].pins[1]='GND'
 assert.throws(()=>auditSensor(parts,limits))
})
