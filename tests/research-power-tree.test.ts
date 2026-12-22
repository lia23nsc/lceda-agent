import test from 'node:test'
import assert from 'node:assert/strict'
import type {Datum,EvidenceIndex} from '../src/agents/research/fact.ts'
import {checkPowerTree,type PowerTree} from '../src/agents/research/power-tree.ts'

const index:EvidenceIndex=new Map([['boundary','user'],['rated','manufacturer'],['pins','library'],['guess','assumption']])
const rated=<T>(value:T,id='rated'):Datum<T>=>({fact:{source:id==='boundary'?'user':'rule',value},evidenceIds:[id]})
const pin=(...ids:string[])=>rated(ids,'pins')
const terminal=(ref:string,rail:string)=>({ref,rail,pin:pin('1'),groundPin:pin('2')})
const cap=(ref:string,rail:string,nf:number)=>({...terminal(ref,rail),nf:rated(nf),ratedMv:rated(6300)})
const ldo=(ref:string,input:string,rail:string,min:number,max:number,iq:number)=>({
  ...terminal(ref,rail),input,inputPin:pin('3'),minMv:rated(min),maxMv:rated(max),limitMa:rated(100),
  inputMinMv:rated(2500),inputMaxMv:rated(5500),dropoutMv:rated(300),iqMa:rated(iq),
  thetaJaCPerW:rated(100),maxJunctionC:rated(110),maxMw:rated(300),inputNf:rated(1000),outputNf:rated(1000)
})
function sample():PowerTree{
  return {
    ambientC:rated(45,'boundary'),
    sources:[{...terminal('J1','VIN'),minMv:rated(4750,'boundary'),maxMv:rated(5250,'boundary'),limitMa:rated(100,'boundary')}],
    regulators:[ldo('U1','VIN','CORE',3200,3400,2),ldo('U2','CORE','SENSE',1750,1850,0.5)],
    loads:[
      {...terminal('U3','CORE'),pin:pin('1','A3'),groundPin:pin('2','B3'),minMv:rated(3000),maxMv:rated(3600),loadMa:rated(60),count:rated(2),bypassNf:rated(100)},
      {...terminal('U4','SENSE'),minMv:rated(1700),maxMv:rated(1900),loadMa:rated(30),count:rated(1),bypassNf:rated(100)},
      {...terminal('J2','VIN'),minMv:rated(4500),maxMv:rated(5500),loadMa:rated(5,'boundary'),count:rated(0),bypassNf:rated(0)}
    ],
    caps:[cap('C1','VIN',1000),cap('C2','CORE',1000),cap('C3','CORE',1000),cap('C4','SENSE',1000),
      cap('C5','CORE',100),cap('C6','CORE',100),cap('C7','SENSE',100)],
    pins:{'J1.1':'VIN','J1.2':'GND','U1.3':'VIN','U1.1':'CORE','U1.2':'GND','U2.3':'CORE','U2.1':'SENSE','U2.2':'GND',
      'U3.1':'CORE','U3.A3':'CORE','U3.2':'GND','U3.B3':'GND','U4.1':'SENSE','U4.2':'GND','J2.1':'VIN','J2.2':'GND',
      ...Object.fromEntries(['VIN','CORE','CORE','SENSE','CORE','CORE','SENSE'].flatMap((rail,i)=>[
        ['C'+(i+1)+'.1',rail],['C'+(i+1)+'.2','GND']]))}
  }
}

function blocked(change:(t:PowerTree)=>void,path:RegExp){
  const t=sample()
  change(t)
  const r=checkPowerTree(t,index)
  assert(!r.ok&&!('value' in r))
  assert(r.issues.some(i=>i.level==='block'&&path.test(i.path)),JSON.stringify(r.issues))
}

test('unproven, assumed, user-substituted or malformed ratings cannot authorize a tree',()=>{
  blocked(t=>t.regulators[0].limitMa=rated(500,'boundary'),/regulators\/0\/limitMa/)
  blocked(t=>t.loads[0].maxMv=rated(5000,'pins'),/loads\/0\/maxMv/)
  blocked(t=>t.regulators[0].iqMa=rated(0,'unregistered'),/regulators\/0\/iqMa/)
  blocked(t=>t.sources[0].limitMa={fact:{value:100,source:'assumption'},evidenceIds:['guess']},/sources\/0\/limitMa/)
  blocked(t=>t.ambientC={fact:{value:null,source:'unknown'},evidenceIds:[]},/ambientC/)
  blocked(t=>t.ambientC=rated(25,'pins'),/ambientC/)
  blocked(t=>t.loads[0].pin=rated(['1'],'boundary'),/loads\/0\/pin/)
  blocked(t=>t.regulators[1].iqMa=rated(-0.2),/regulators\/1\/iqMa/)
  blocked(t=>t.loads[0].loadMa=rated(NaN),/loads\/0\/loadMa/)
  blocked(t=>t.loads[0].count=rated(0.5),/loads\/0\/count/)
  blocked(t=>Object.assign(t.sources[0],{approved:true}),/sources\/0/)
  for(const raw of [null,{},[],{...sample(),caps:[null]},{...sample(),pins:null}])assert(!checkPowerTree(raw,index).ok)
})

test('rejects duplicate drivers, orphan branches, a floating rail and even a disconnected cycle',()=>{
  blocked(t=>t.sources.push({...t.sources[0],ref:'J3'}),/sources\/1/)
  blocked(t=>{t.regulators[0].input='SENSE';t.pins['U1.3']='SENSE'},/regulators\/\d+\/input/)
  blocked(t=>{t.regulators[0].input='GHOST';t.pins['U1.3']='GHOST'},/regulators\/0\/input/)
  blocked(t=>{t.loads[1].rail='GHOST';t.pins['U4.1']='GHOST'},/loads\/1\/rail/)
  blocked(t=>{t.loads.splice(1,1);delete t.pins['U4.1'];delete t.pins['U4.2']},/regulators\/1\/rail/)
  blocked(t=>t.loads.push({...t.loads[0]}),/loads\/3/)
  blocked(t=>t.regulators[0].rail='GND',/regulators\/0\/rail/)
})

test('matches every real supply pin, return and capacitor pad to the intended net',()=>{
  for(const key of ['U1.3','U1.1','U3.B3','U3.A3','J1.1','C6.2','C1.1']){
    blocked(t=>delete t.pins[key],new RegExp('pins/'+key))
    blocked(t=>t.pins[key]=t.pins[key]==='GND'?'VIN':'GND',new RegExp('pins/'+key))
  }
  blocked(t=>t.loads[0].pin=pin('1','1'),/loads\/0\/pin/)
  blocked(t=>t.regulators[1].inputPin=pin('1'),/U2\.1/)
  blocked(t=>t.loads[0].pin=pin('1'),/U3\.A3/)
  blocked(t=>t.pins['U1.4']='VIN',/U1\.4/)
})

test('multiple domains on the same device may share a ground but not a power pin',()=>{
  const t=sample()
  const analog={...t.loads[1],ref:'U3',pin:pin('C7'),groundPin:pin('B3')}
  t.loads[1]=analog
  delete t.pins['U4.1'];delete t.pins['U4.2']
  t.pins['U3.C7']='SENSE'
  const r=checkPowerTree(t,index)
  assert(r.ok)
  assert.equal(r.value.rails.find(v=>v.rail==='VIN')?.loadMa,97.5)
  analog.pin=pin('A3')
  assert(!checkPowerTree(t,index).ok)
})

test('uses worst-case voltage extremes, cascaded input current and board thermal limits',()=>{
  blocked(t=>t.regulators[1].inputMaxMv=rated(3399),/regulators\/1\/inputMaxMv/)
  blocked(t=>t.regulators[1].inputMinMv=rated(3201),/regulators\/1\/inputMinMv/)
  blocked(t=>t.regulators[0].dropoutMv=rated(1351),/regulators\/0\/dropoutMv/)
  blocked(t=>t.loads[0].minMv=rated(3201),/loads\/0\/minMv/)
  blocked(t=>t.loads[2].maxMv=rated(5249),/loads\/2\/maxMv/)
  blocked(t=>t.sources[0].limitMa=rated(97),/sources\/0\/limitMa/)
  blocked(t=>t.regulators[0].limitMa=rated(90),/regulators\/0\/limitMa/)
  blocked(t=>t.regulators[0].maxMw=rated(196),/regulators\/0\/maxMw/)
  blocked(t=>t.regulators[0].maxJunctionC=rated(64.6),/regulators\/0\/maxJunctionC/)
})

test('one capacitor cannot satisfy two stages or a different rail, all voltage ratings cover maximum voltage',()=>{
  blocked(t=>t.caps[0].nf=rated(100),/U1\/3/)
  blocked(t=>t.caps[3].nf=rated(100),/U2\/1/)
  blocked(t=>t.caps[2].nf=rated(100),/U2\/3/)
  blocked(t=>t.caps[4].nf=rated(1000),/U3\/1/)
  blocked(t=>t.caps[2].ratedMv=rated(3399),/caps\/2\/ratedMv/)
  blocked(t=>t.caps[1].ref='C1',/caps\/1/)
  const t=sample()
  t.caps[3].nf=rated(100)
  const result=checkPowerTree(t,index)
  assert(!result.ok&&result.issues[0].evidenceIds.includes('rated'))
})

test('cascaded linear regulators budget each load once, including board ground current',()=>{
  const t=sample()
  t.regulators.reverse()
  const before=structuredClone(t),r=checkPowerTree(t,index)
  assert.deepEqual(t,before)
  assert(r.ok,JSON.stringify(r))
  const vin=r.value.rails.find(row=>row.rail==='VIN')!,first=r.value.regulators.find(row=>row.ref==='U1')!
  assert.equal(vin.loadMa,97.5)
  assert.equal(vin.remainingMa,2.5)
  assert.equal(first.inputMa,92.5)
  assert.equal(first.headroomMv,1050)
  assert.equal(first.dissipationMw,196.025)
  assert(Math.abs(first.riseC-19.6025)<1e-8)
  assert(Math.abs(first.junctionC-64.6025)<1e-8)
  assert.equal(r.value.caps.length,7)
  assert(vin.evidenceIds.includes('boundary')&&vin.evidenceIds.includes('rated'))
})

test('direct rails and external ports without a bypass requirement need no regulator or fake capacitor',()=>{
  const t=sample()
  t.regulators=[];t.loads=[t.loads[2]];t.caps=[]
  t.pins=Object.fromEntries(Object.entries(t.pins).filter(([key])=>key.startsWith('J')))
  const r=checkPowerTree(t,index)
  assert(r.ok)
  assert.equal(r.value.rails[0].loadMa,5)
  t.ambientC={fact:{source:'unknown',value:null},evidenceIds:[]}
  assert(checkPowerTree(t,index).ok)
})

test('parallel bypass groups need independent qualified parts without adding the device current twice',()=>{
  const t=sample()
  t.loads[0].parallel=[{count:rated(1),bypassNf:rated(4700)}]
  const missing=checkPowerTree(t,index)
  assert(!missing.ok&&missing.issues.some(i=>i.message.includes('4700')))
  t.caps.push(cap('C8','CORE',4700))
  Object.assign(t.pins,{'C8.1':'CORE','C8.2':'GND'})
  const r=checkPowerTree(t,index)
  assert(r.ok)
  assert.equal(r.value.rails.find(v=>v.rail==='VIN')?.loadMa,97.5)
  assert.equal(r.value.caps.length,8)
  const load=r.value.loads.find(v=>v.ref==='U3')!
  assert.equal(load.lowerHeadroomMv,200)
  assert.equal(load.upperHeadroomMv,200)
  for(const spec of [{count:rated(2),bypassNf:rated(4700)},{count:rated(1),bypassNf:rated(4700,'boundary')},
    {count:rated(0.5),bypassNf:rated(4700)},{count:rated(1),bypassNf:rated(0)}]){
    t.loads[0].parallel=[spec]
    assert(!checkPowerTree(t,index).ok)
  }
})

test('additional DC branches cannot duplicate an existing load or make a floating rail active',()=>{
  const t=sample(),branch={ref:'R1',rail:'CORE',loadMa:1,evidenceIds:['rated']}
  for(const branches of [[{...branch,ref:'U3'}],[branch,branch],[{...branch,rail:'other'}],
    [{...branch,evidenceIds:['guess']}],[{...branch,loadMa:-1}]])assert(!checkPowerTree(t,index,branches).ok)
  const r=checkPowerTree(t,index,[branch])
  assert(r.ok)
  assert.equal(r.value.rails.find(v=>v.rail==='VIN')?.loadMa,98.5)
  t.loads.splice(1,1);delete t.pins['U4.1'];delete t.pins['U4.2']
  assert(!checkPowerTree(t,index,[{...branch,rail:'SENSE',loadMa:0}]).ok)
})
