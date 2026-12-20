import test from 'node:test'
import assert from 'node:assert/strict'
import {supplyRange,validateCanPins} from '../src/agents/research/can-live.ts'
test('use operating range, never an absolute maximum',()=>{
  assert.throws(()=>supplyRange([{page:1,text:'Supply voltage, VCC –0.3 6 V'}]))
  assert.deepEqual(supplyRange([{page:3,text:'Supply voltage, VCC 4.5 5.5 V'}]),{page:3,minMv:4500,maxMv:5500})
})
test('same pad count does not permit CAN polarity reversal',()=>{
 const labels=['D','GND','VCC','R','Vref','CANL','CANH','RS']
 const pins=labels.map((name,i)=>({name,number:String(i+1)}))
 validateCanPins(pins)
 pins[5].name='CANH'
 assert.throws(()=>validateCanPins(pins))
})
import {checkPlacement} from '../src/agents/research/execution.ts'
test('two pin connector is distinct from four pin',()=>{
 const p={ref:'J2',purpose:'HDR2',query:'2.54-1*2'}
 const pins=['1','2'].map(number=>({number,name:number}))
 const data={componentId:'x',designator:'J2',deviceName:p.query,pins}
 checkPlacement(p,data)
 assert.throws(()=>checkPlacement(p,{...data,pins:[...pins,...pins]}))
})
import {tiOrderPage,compileCanModule} from '../src/agents/research/can-live.ts'
test('resolve orderable number without applying generic suffix removal',()=>{
  assert.equal(tiOrderPage('X123DR'),'https://www.ti.com/product/X123/part-details/X123DR')
  for(const s of ['../DR','X123','X123DR?','X123dr'])assert.throws(()=>tiOrderPage(s))
})
test('missing position, simultaneous aliases and extra parts cannot reach EDA',()=>{
  const fake={model:'U',bypassNf:100}
  const raw={mpn:'U',reason:'demo',parts:[{ref:'U1',spec:'U',pins:{1:'CANH',2:'H'}}]}
  const check=(position?:string)=>compileCanModule(raw,fake as never,{position,boardMv:3300,logicMv:3300} as never,{} as never)
  assert.throws(()=>check())
  assert.throws(()=>check('middle'),/ambiguous/)
})
import {auditCanNets} from '../src/agents/research/can-audit.ts'
test('reject swapped differential pair even if every receipt agrees',()=>{
 const refs={chip:'U2',cap:'C1',host:'J2',bus:'J1'}
 const groups=[
  ['TX','U2.1','J2.3'],['RX','U2.4','J2.4'],['GND','U2.2','U2.8','C1.1','J2.2'],
  ['VCC','U2.3','C1.2','J2.1'],['H','U2.7','J1.2'],['L','U2.6','J1.1']]
 const nets=groups.map(([name,...pins])=>({name,pins}))
 assert.throws(()=>auditCanNets(refs,nets))
 nets[4].pins[1]='J1.1'
 nets[5].pins[1]='J1.2'
 auditCanNets(refs,nets)
})
