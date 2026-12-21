import assert from 'node:assert/strict'
import {readFileSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import type {PinNet} from '../../lceda/schematic-netlist.ts'

export function auditFilter(root:string){
  const read=(k:string)=>{
    const f=join(root,k+'.json')
    assert(lstatSync(f).isFile())
    return JSON.parse(readFileSync(f,'utf8'))
  }
  const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const eda=(k:string)=>read('eda/'+k)
  const {design,wiring,research}=read('generated')
  const request=read('request')
  assert(research.rules==='rc-lowpass-v1'&&research.taskId===request.taskId&&research.sources===hash(request))
  assert.deepEqual(eda('input'),{design,wiring})
  assert.deepEqual(eda('research'),research)
  const {attempt}=read('accepted')
  assert(Number.isInteger(attempt)&&attempt>0&&attempt<=3)
  const proposal=JSON.parse(read('attempt-'+attempt).content)
  const p=eda('1-PROJECT').r.data,page=eda('intent-2').page
  assert(page&&p.isolated&&!p.reused&&p.sessionId&&p.projectId)
  const stages=['PROJECT','SEARCH','SEARCH','SEARCH','FOOTPRINT','PLACE','PLACE','PLACE','PLACE','WIRE','SCH_REVIEW']
  const placed=new Map<string,string>()
  const footprints=eda('5-FOOTPRINT').r.data.details
  const expected=new Map([['HDR2','2.54-1*2'],['100nF','CC0603KRX7R9BB104'],['10k','0603WAF1002T5E']])
  for(const [i,stage] of stages.entries()){
    const {input,r}=eda((i+1)+'-'+stage),intent=eda('intent-'+(i+1))
    assert.deepEqual(intent.input,input)
    assert.deepEqual(intent.research,research)
    assert(r.ok&&intent.seq===i+1&&intent.stage===stage)
    if(i)assert(intent.page===page&&intent.id===p.sessionId&&intent.uuid===p.projectId)
    if(stage!=='PLACE')continue
    const item=r.data,ref=item.designator
    assert(ref===input.designator&&item.componentId&&item.lcsc===input.lcsc&&!placed.has(ref))
    const part=proposal.parts.find((v:{ref:string})=>v.ref===ref)
    assert(expected.get(part.spec)===item.deviceName)
    assert(design.parts.some((v:{ref:string,purpose:string})=>v.ref===ref&&v.purpose===part.spec))
    assert(footprints.some((d:Record<string,unknown>)=>d.lcsc===item.lcsc&&d.deviceName===item.deviceName&&
      d.pads===2&&d.libraryKind==='official'&&d.footprintUuid))
    assert.deepEqual(item.pins.map((pin:{number:string,name:string})=>pin.number+':'+pin.name).sort(),['1:1','2:2'])
    placed.set(ref,part.spec)
  }
  assert(placed.size===4&&proposal.parts.length===4&&design.parts.length===4)
  assert.deepEqual([...placed.values()].sort(),['100nF','10k','HDR2','HDR2'])
  const declared=new Map<string,string[]>()
  for(const {ref,pins} of proposal.parts){
    assert.deepEqual(Object.keys(pins),['1','2'])
    const signals=[pins[1],pins[2]]
    if(placed.get(ref)==='HDR2')assert(signals[1]==='GND'&&['IN','OUT'].includes(signals[0]))
    else assert.deepEqual([...signals].sort(),placed.get(ref)==='10k'?['IN','OUT']:['GND','OUT'])
    signals.forEach((net,i)=>declared.set(net,[...(declared.get(net)??[]),ref+'.'+(i+1)]))
  }
  assert(declared.get('IN')?.length===2&&declared.get('OUT')?.length===3&&declared.get('GND')?.length===3)
  const wire=eda('10-WIRE')
  for(const nets of [wiring.nets,wire.input.nets,eda('saved'),eda('reopened')] as PinNet[][]){
    assert.equal(nets.length,3)
    for(const [name,pins] of declared)assert.deepEqual(nets.find(n=>n.name===name)?.pins.slice().sort(),pins.slice().sort())
  }
  const review=eda('11-SCH_REVIEW').r.data
  assert(wire.r.data.wiringVerified&&!wire.r.data.issues.length&&!wire.r.data.floatingPins?.total)
  assert(review.verdict==='pass'&&review.schematic.components===4&&review.schematic.nets===3&&review.schematic.pins===8)
  assert(review.schematic.erc.errors===0&&review.schematic.erc.warnings===0&&!review.schematic.singlePinNets.length)
  const first=eda('closed-11'),last=eda('closed-12')
  assert(first.id===p.sessionId&&first.uuid===p.projectId&&last.uuid===first.uuid&&last.id&&last.id!==first.id)
  // Independent check from the transfer function with 100 ohm source and 1 Mohm load.
  const dc=1/(1+10100/1e6)
  const hz=1/(2*Math.PI*10100*dc*1e-7)
  assert(Math.abs(proposal.claims.cutoffHz-hz)<=0.5&&Math.abs(proposal.claims.gain-dc)<=0.001)
  return {hz,dc,closed:2}
}
