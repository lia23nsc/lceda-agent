import test from 'node:test'
import assert from 'node:assert/strict'
import {parseDevice,comparePins,type DeviceV1} from '../src/agents/research/device.ts'
function fixture(pkg:string){
  const identity={manufacturer:'Demo',mpn:'X-'+pkg,package:pkg}
  const doc={identity,id:pkg,sourceUrl:'https://example.invalid/x',finalUrl:'https://example.invalid/x',revision:'1',sha256:'1'.repeat(64),bytes:12,fetchedAt:'2025-01-01',parserVersion:'1'}
  const labels=pkg==='A'?['VDD','GND']:['GND','VDD']
  const device:DeviceV1={identity,version:1,documentIds:[pkg],limits:{},requirements:{},
    pins:labels.map((label,i)=>({number:'A'+i,label,role:label,policy:'connect',evidenceIds:[label]})),
    evidence:labels.map((label,i)=>({id:label,kind:'manufacturer',field:'pins/A'+i,raw:label,unit:null,documentId:pkg,page:1,locator:'row '+i,conditions:[pkg],inputs:[]}))}
  return {doc,device,actual:{ref:'U1',pins:device.pins.map(p=>({number:p.number,name:p.label}))}}
}
test('package and order code are inseparable',()=>{
  const a=fixture('A'),b=fixture('B')
  assert(!parseDevice({...a.device,identity:b.device.identity},[a.doc]).ok)
  for(const x of [a,b]){
    assert(parseDevice(x.device,[x.doc]).ok)
    assert(comparePins(x.device,x.actual).ok)
  }
  assert(!comparePins(a.device,b.actual).ok)
})
test('unknown pads and invalid page block selection',()=>{
  const {device,doc,actual}=fixture('A')
  actual.pins.push({number:'3',name:'EP'})
  assert(!comparePins(device,actual).ok)
  device.evidence[0].page=0
  assert(!parseDevice(device,[doc]).ok)
})
