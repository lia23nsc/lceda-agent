import test from 'node:test'
import assert from 'node:assert/strict'
import {orderLink,compareReadings,checkPinLabels,checkGate} from '../src/agents/research/cross.ts'
const url='https://www.ti.com/product/X123/part-details/X123DBVR'
const html='<meta content="X123DBVR - gate in a SOT-23 (DBV) package with 5 pins"><a href="/lit/gpn/X123">'
test('reject family near match and package collision',()=>{
 assert.throws(()=>orderLink(url,html.replace('X123DBVR','X123DBVT')))
 assert.throws(()=>orderLink(url,html.replace('DBV)','ABC)')))
 assert.equal(orderLink(url,html).url,'https://www.ti.com/lit/gpn/X123')
})
test('accepts TI order suffixes whose package code is not contiguous with the family',()=>{
 const url='https://www.ti.com/product/TMP117/part-details/TMP117AIDRVR'
 const html='<meta content="TMP117AIDRVR - sensor in a WSON (DRV) package with 6 pins"><a href="/lit/gpn/TMP117">'
 assert.equal(orderLink(url,html).code,'DRV')
})
const fields={pins:['B','A','GND','Y','VCC'],minV:1.8,maxV:5.5,nf:100,logic:'AND',drive:'push-pull'}
test('disagreement is a stop, not majority voting',()=>{
 assert.throws(()=>compareReadings(fields,{...fields,minV:1.65}))
 assert.throws(()=>compareReadings(fields,{...fields,pins:['A','B','GND','Y','VCC']}))
 assert.throws(()=>compareReadings(fields,{...fields,drive:'open-drain'}))
 compareReadings(fields,fields)
})
test('library and role checks do not assume a particular pin order',()=>{
 const pins=fields.pins.map((name,i)=>({name,number:String(i+1)}))
 checkPinLabels(fields.pins,pins)
 assert.throws(()=>checkPinLabels(fields.pins,pins.reverse().slice(1)))
 const parts=[{ref:'U1',spec:'X',pins:{1:'B',2:'A',3:'GND',4:'Y',5:'VCC'}},
 {ref:'C1',spec:'100nF',pins:{1:'GND',2:'VCC'}},{ref:'J1',spec:'HDR4',pins:{1:'VCC',2:'GND',3:'A',4:'B'}},
 {ref:'J2',spec:'HDR2',pins:{1:'Y',2:'GND'}}]
 assert.equal(checkGate(parts,'X',fields).wiring.nets.length,5)
 parts[0].pins[1]='A'
 assert.throws(()=>checkGate(parts,'X',fields))
})
import {locateProof} from '../src/agents/research/cross.ts'
test('cross-check against the correct column and operating section',()=>{
 const text=['DBV package','Pin Functions','1 B I','2 A I','3 GND Power','4 Y Output','5 VCC Power',
 'Positive-AND Gate','VOH High-level output voltage','VOL Low-level output voltage',
 'Absolute Maximum Ratings','Supply voltage 0 7 V','Recommended Operating Conditions',
 'Supply voltage 1.8 5.5 V','0.1 µF bypass capacitor'].join('\n')
 const locate=(t:string)=>locateProof(fields,[{text:t,page:1}],'DBV')
 assert.throws(()=>locate(text.replace('1 B I','2 B I')))
 assert.throws(()=>locate(text.replace('Recommended Operating Conditions','Absolute Maximum Ratings')))
 assert.throws(()=>locate(text+'\nSupply voltage 2.5 3.6 V'))
 assert.throws(()=>locate(text+'\nOpen-drain output'))
 assert.throws(()=>locate(text.replace('0.1 µF','1 µF')))
 assert.equal(locate(text).pins.length,5)
})
import {auditLogicNets} from '../src/agents/research/can-audit.ts'
test('independent terminal grouping rejects crossed connector input',()=>{
 const refs={chip:'U1',cap:'C1',host:'J1',bus:'J2'}
 const nets=[['VCC','U1.5','J1.1','C1.2'],['GND','U1.3','J1.2','J2.2','C1.1'],
   ['A','J1.4','U1.1'],['B','J1.3','U1.2'],['Y','J2.1','U1.4']].map(([name,...pins])=>({name,pins}))
 const labels=['A','B','GND','Y','VCC']
 assert.throws(()=>auditLogicNets(refs,nets,labels))
 nets[2].pins[0]='J1.3'
 nets[3].pins[0]='J1.4'
 auditLogicNets(refs,nets,labels)
})
