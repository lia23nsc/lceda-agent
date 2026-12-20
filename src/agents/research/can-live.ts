import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {checkCanNode} from './can.ts'
import {catalog,type Component} from '../circuit.ts'
import {parsePlan,validateWiring,type PinMap} from '../open-design.ts'
import {exact} from './fact.ts'

type Page={page:number,text:string}
export function supplyRange(pages:Page[]){
  const rows=pages.flatMap(p=>Array.from(p.text.matchAll(/^Supply voltage, VCC (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) V\s*$/gm),
    m=>({page:p.page,minMv:Number(m[1])*1000,maxMv:Number(m[2])*1000})))
  assert.equal(rows.length,1,'missing or conflicting operating voltage')
  return rows[0]
}

// This profile was reviewed after the blind candidate round. Do not score it as a new blind trial.
export const canModel='SN65HVD230DR'
export const revisionHash='e98fc0c59168c035d7958111924dae7e21e46ab45bdfd6400aef048299d6d716'
const labels=['D','GND','VCC','R','VREF','CANL','CANH','RS']
export function validateCanPins(pins:PinMap['pins']){
  assert.equal(pins.length,labels.length)
  for(const [i,label] of labels.entries()){
    const p=pins.find(p=>String(p.number)===String(i+1))
    assert.equal(p?.name.trim().toUpperCase(),label,'PIN_MISMATCH '+(i+1))
  }
}
export function readCanFacts(bytes:Buffer,pages:Page[]){
  assert.equal(createHash('sha256').update(bytes).digest('hex'),revisionHash)
  const evidence:{page:number,field:string}[]=[]
  function field(page:number,key:string,re:RegExp){
    const p=pages[page-1]
    assert.equal(p.page,page)
    const m=p.text.match(re)
    assert(m,'missing '+key)
    evidence.push({page,field:key})
    return m[1]
  }
  const voltage=supplyRange(pages)
  assert.equal(voltage.page,6)
  const mv=(n:number,k:string,r:RegExp)=>Number(field(n,k,r))*1000
  const chip={...voltage,vio:null,
    maxRate:Number(field(1,'rate',/Data Rates.*?up to ([\d.]+) Mbps/))*1000000,
    vih:mv(6,'VIH',/VIH D, R ([\d.]+) V/),vil:mv(6,'VIL',/VIL D, R ([\d.]+) V/),
    high:mv(7,'VOH',/VOH High-level output voltage .*?Figure 22 ([\d.]+) V/),
    low:mv(7,'VOL',/VOL Low-level output voltage .*?Figure 22 ([\d.]+)/),
    max:voltage.maxMv,limit:voltage.maxMv}
  field(5,'package',/SN65HVD230D \(Marked as VP230\)/)
  const pins=labels.map((name,i)=>{
    field(5,name,new RegExp('^'+name+'\\s+'+(i+1)+'\\s','im'))
    return {name,number:String(i+1)}
  })
  field(5,'mode',/strong pull down to GND = high speed mode/)
  field(20,'reference',/Vref pin is not used it may be left floating/)
  const bypassNf=Number(field(32,'decoupling',/decoupled with a (\d+)-nF ceramic capacitor/))
  return {model:canModel,chip,pins,bypassNf,mode:'RS low for high speed',reference:'unused Vref may float',evidence}
}
type Conditions=Parameters<typeof checkCanNode>
export function compileCanModule(raw:unknown,facts:ReturnType<typeof readCanFacts>,request:Conditions[0],host:Conditions[1]){
  assert(exact(raw,'mpn,reason,parts')&&raw.mpn===facts.model&&typeof raw.reason==='string'&&Array.isArray(raw.parts))
  assert(request.position==='middle'&&request.boardMv===3300&&request.logicMv===3300)
  const parts:Component[]=structuredClone(raw.parts)
  for(const alias of ['CANH','CANL']){
    const nets=parts.flatMap(p=>Object.values(p.pins))
    if(!nets.includes(alias))continue
    assert(!nets.includes(alias.slice(-1)),'ambiguous net names')
    for(const p of parts)for(const [n,name] of Object.entries(p.pins))if(name===alias)p.pins[n]=alias.slice(-1)
  }
  const wiring={nets:[] as {name:string,pins:string[]}[],unused:[] as string[]}
  const groups=new Map<string,string[]>()
  const maps:PinMap[]=[]
  const specs=new Set([facts.model,'HDR4','HDR2','100nF'])
  assert.equal(facts.bypassNf,100)
  for(const part of parts){
    assert(exact(part,'ref,spec,pins')&&specs.delete(part.spec),'missing, duplicate or unsupported candidate')
    const {ref,spec,pins}=part
    const chip=spec===facts.model
    const n=chip?8:spec==='HDR4'?4:2
    assert(typeof ref==='string'&&ref.startsWith(chip?'U':spec==='100nF'?'C':'J'))
    assert(exact(pins,Array.from({length:n},(_,i)=>i+1).join(',')))
    const seq=Array.from({length:n},(_,i)=>pins[i+1])
    if(spec==='HDR4')assert.deepEqual(seq,['VCC','GND','TX','RX'])
    if(spec==='HDR2')assert.deepEqual(seq,['H','L'])
    if(spec==='100nF')assert.deepEqual([...seq].sort(),['GND','VCC'])
    if(chip){
      const [txd,ground,vcc,rxd,reference,canl,canh,rs]=seq
      assert(vcc==='VCC'&&reference==='NC'&&rs==='GND','mode or reference mismatch')
      const gate=checkCanNode(request,host,facts.chip,{txd,ground,rxd,canl,canh,startup:'normal',termination:[]})
      if(!gate.ok)throw Error(gate.issues[0].message)
    }
    maps.push({ref,pins:chip?facts.pins:Object.keys(pins).map(number=>({number,name:number}))})
    for(const [number,net] of Object.entries(pins)){
      const id=ref+'.'+number
      if(net==='NC')wiring.unused.push(id)
      else groups.set(net,[...(groups.get(net)??[]),id])
    }
  }
  assert(!specs.size)
  wiring.nets=Array.from(groups,([name,pins])=>({name,pins}))
  validateWiring(wiring,maps)
  const design=parsePlan({title:'CAN interface',modules:['CAN'],questions:[],parts:parts.map(({ref,spec})=>({ref,purpose:spec,query:catalog[spec]??spec}))})
  return {design,wiring}
}

export function tiOrderPage(mpn:string){
  const match=/^([A-Z][A-Z0-9]{1,30})DR$/.exec(mpn)
  assert(match,'unsupported TI SOIC reel number')
  return 'https://www.ti.com/product/'+match[1]+'/part-details/'+mpn
}
