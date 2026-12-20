import assert from 'node:assert/strict'
import {join} from 'node:path'
import {lstatSync,readFileSync} from 'node:fs'
import type {PinNet} from '../../lceda/schematic-netlist.ts'

type Refs={chip:string,cap:string,host:string,bus:string}
// Independent of the proposal compiler. Scope: single supply, high speed, intermediate node.
export function auditCanNets(refs:Refs,nets:PinNet[]){
  const {chip:u,cap:c,host:j,bus:b}=refs
  assert.equal(new Set(Object.values(refs)).size,4)
  assert.equal(nets.length,6)
  const actual=new Map(nets.map(n=>[n.name,[...n.pins].sort()]))
  const compare=(name:string,pins:string[])=>assert.deepEqual(actual.get(name),pins.sort(),name)
  compare('TX',[u+'.1',j+'.3'])
  compare('RX',[u+'.4',j+'.4'])
  compare('H',[u+'.7',b+'.1'])
  compare('L',[u+'.6',b+'.2'])
  const supply=actual.get('VCC')!
  const first=supply.includes(c+'.1')
  compare('VCC',[u+'.3',j+'.1',c+(first?'.1':'.2')])
  compare('GND',[u+'.2',u+'.8',j+'.2',c+(first?'.2':'.1')])
}
export function auditLogicNets(refs:Refs,nets:PinNet[],labels:string[]){
  assert.deepEqual([...labels].sort(),['A','B','GND','VCC','Y'])
  assert.equal(new Set(Object.values(refs)).size,4)
  const expected=new Map<string,string[]>()
  function append(ref:string,order:string[]){
    order.forEach((n,i)=>expected.set(n,[...(expected.get(n)??[]),ref+'.'+(i+1)]))
  }
  append(refs.chip,labels)
  append(refs.host,['VCC','GND','A','B'])
  append(refs.bus,['Y','GND'])
  const supply=nets.find(n=>n.name==='VCC')
  append(refs.cap,supply?.pins.includes(refs.cap+'.1')?['VCC','GND']:['GND','VCC'])
  assert.equal(nets.length,expected.size)
  for(const [name,pins] of expected)assert.deepEqual(nets.find(n=>n.name===name)?.pins.slice().sort(),pins.sort())
}
export function auditCanProject(root:string){return auditFourParts(root)}
export function auditLogicProject(root:string,device:{mpn:string,reading:{pins:string[]}}){
  return auditFourParts(root,device)
}
function auditFourParts(root:string,device?:{mpn:string,reading:{pins:string[]}}){
  const read=(name:string)=>{
    const file=join(root,name+'.json')
    assert(lstatSync(file).isFile())
    return JSON.parse(readFileSync(file,'utf8'))
  }
  const eda=(key:string)=>read('eda/'+key)
  const {design,wiring,research}=read('generated')
  assert.deepEqual(eda('research'),research)
  assert.deepEqual(eda('input'),{design,wiring})
  const p=eda('1-PROJECT').r.data
  assert(p.projectId&&p.sessionId&&p.isolated===true&&p.reused===false)
  const page=eda('intent-2').page
  assert(page)
  const stages=['PROJECT','SEARCH','SEARCH','SEARCH','SEARCH','FOOTPRINT','PLACE','PLACE','PLACE','PLACE','WIRE','SCH_REVIEW']
  const actual=new Map()
  for(const [i,stage] of stages.entries()){
    const {r,input}=eda((i+1)+'-'+stage),intent=eda('intent-'+(i+1))
    assert(r.ok&&intent.seq===i+1&&intent.stage===stage)
    assert.deepEqual(intent.research,research)
    assert.deepEqual(intent.input,input)
    if(i)assert(intent.uuid===p.projectId&&intent.id===p.sessionId&&intent.page===page)
    if(stage==='PLACE'){
      assert(r.data.componentId&&r.data.lcsc===input.lcsc&&r.data.designator===input.designator)
      actual.set(r.data.deviceName,r.data)
    }
  }
  const footprint=eda('6-FOOTPRINT').r.data
  function ref(mpn:string,names:string){
    const part=actual.get(mpn)
    assert(part)
    const pads=names.split(' ')
    assert.deepEqual(part.pins.map((x:{number:string,name:string})=>x.number+':'+x.name.toUpperCase()).sort(),
      pads.map((v,i)=>(i+1)+':'+v))
    const hits=footprint.details.filter((d:Record<string,unknown>)=>d.deviceName===mpn&&d.lcsc===part.lcsc)
    assert(hits.length===1&&hits[0].pads===pads.length&&hits[0].libraryKind==='official'&&hits[0].footprintUuid)
    return part.designator
  }
  const refs={chip:device?ref(device.mpn,device.reading.pins.join(' ')):ref('SN65HVD230DR','D GND VCC R VREF CANL CANH RS'),cap:ref('CC0603KRX7R9BB104','1 2'),
    host:ref('2.54-1*4','1 2 3 4'),bus:ref('2.54-1*2','1 2')}
  const wire=eda('11-WIRE')
  for(const nets of [wiring.nets,wire.input.nets,eda('saved'),eda('reopened')]){
    if(device)auditLogicNets(refs,nets,device.reading.pins)
    else auditCanNets(refs,nets)
  }
  assert.deepEqual(wiring.unused,device?[]:[refs.chip+'.5'])
  assert(wire.r.data.wiringVerified&&!wire.r.data.issues.length)
  if(device)assert(!Object.hasOwn(wire.r.data,'floatingPins')||wire.r.data.floatingPins.total===0)
  else assert.deepEqual(wire.r.data.floatingPins,{total:1,sample:[refs.chip+'.5:VREF']})
  const review=eda('12-SCH_REVIEW').r.data
  assert(review.verdict==='pass'&&review.schematic.components===4&&review.schematic.nets===(device?5:6))
  assert(review.schematic.erc.errors===0&&review.schematic.erc.warnings===0&&!review.schematic.singlePinNets.length)
  const a=eda('closed-12'),b=eda('closed-13')
  assert(a.uuid===p.projectId&&b.uuid===a.uuid&&a.id===p.sessionId&&b.id&&b.id!==a.id)
  return {status:'verified',parts:4,nets:device?5:6,closed:2}
}
