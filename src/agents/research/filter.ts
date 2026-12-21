import assert from 'node:assert/strict'
import {catalog,type Component} from '../circuit.ts'
import {parsePlan,validateWiring} from '../open-design.ts'
import {exact} from './fact.ts'

export const experiment={sourceOhm:100,loadOhm:1000000,targetHz:160,toleranceHz:5,minGain:0.98,
  resistorTolerance:0.01,capacitorTolerance:0.10,rangeHz:[135,185]}
export function evaluateFilter(ohm:number,nf:number,claims:unknown){
  assert(exact(claims,'cutoffHz,gain'),'only checkable numeric claims are supported')
  const e=experiment
  const frequency=(r:number,c:number)=>(1/(e.sourceOhm+r)+1/e.loadOhm)*1e9/(2*Math.PI*c)
  const cutoffHz=frequency(ohm,nf)
  const gain=e.loadOhm/(e.loadOhm+ohm+e.sourceOhm)
  const minHz=frequency(ohm*(1+e.resistorTolerance),nf*(1+e.capacitorTolerance))
  const maxHz=frequency(ohm*(1-e.resistorTolerance),nf*(1-e.capacitorTolerance))
  assert(Math.abs(cutoffHz-e.targetHz)<=e.toleranceHz&&gain>=e.minGain,'nominal requirements not met')
  assert(minHz>=e.rangeHz[0]&&maxHz<=e.rangeHz[1],'tolerance limits not met')
  assert(typeof claims.cutoffHz==='number'&&Math.abs(cutoffHz-claims.cutoffHz)<=0.5,'cutoff claim mismatch')
  assert(typeof claims.gain==='number'&&Math.abs(gain-claims.gain)<=0.001,'gain claim mismatch')
  return {cutoffHz,gain,minHz,maxHz}
}
export const resistors=new Map([['10k',{ohm:10000,query:'C25804'}],['4.7k',{ohm:4700,query:'C23162'}],['2k',{ohm:2000,query:'C22975'}]])
export function compileFilter(raw:unknown){
  assert(exact(raw,'parts,claims')&&Array.isArray(raw.parts)&&raw.parts.length===4)
  const parts:Component[]=raw.parts
  const groups=new Map<string,string[]>()
  const used=new Set<string>()
  let ohm=0
  const design=parsePlan({title:'Passive low pass',modules:['RC'],questions:[],parts:parts.map(p=>{
    assert(exact(p,'ref,spec,pins')&&exact(p.pins,'1,2'))
    const {spec,ref,pins}=p
    const resistor=resistors.get(spec)
    const role=resistor?'R':spec==='100nF'?'C':spec==='HDR2'?'J':''
    assert(role&&ref.startsWith(role))
    if(resistor)ohm=resistor.ohm
    const key=role==='J'?pins[1]+':'+pins[2]:Object.values(pins).sort().join(':')
    assert(role==='J'?['IN:GND','OUT:GND'].includes(key):role==='R'?key==='IN:OUT':key==='GND:OUT','topology mismatch')
    assert(!used.has(key))
    used.add(key)
    for(const [n,net] of Object.entries(pins))groups.set(net,[...(groups.get(net)??[]),ref+'.'+n])
    return {ref,query:resistor?.query??catalog[spec],purpose:spec}
  })})
  const audit=evaluateFilter(ohm,100,raw.claims)
  const wiring={nets:Array.from(groups,([name,pins])=>({name,pins})),unused:[]}
  validateWiring(wiring,parts.map(({ref})=>({ref,pins:['1','2'].map(number=>({number,name:number}))})))
  return {design,wiring,audit}
}
