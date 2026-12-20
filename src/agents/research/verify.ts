import assert from 'node:assert/strict'
import {readFileSync,lstatSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import type {PinNet} from '../../lceda/schematic-netlist.ts'

type Reference={taskId:string,revision:number,roles:Record<string,string>}
type RecordData={stage:string,result:{project?:string,session?:string,parts?:string[],nets?:PinNet[],closed?:boolean,saved?:boolean,errors?:number}}
type Fixture={mode:string,input:{taskId:string,revision:number,nets:PinNet[],parts:string[]},records:RecordData[],stage:string}
export function verifyFixture(data:Fixture,reference:Reference){
  assert.equal(data.mode,'fixture')
  assert.equal(data.stage,'REOPEN')
  assert(reference.taskId&&reference.revision>0&&data.input.taskId===reference.taskId&&data.input.revision===reference.revision)
  assert.deepEqual(data.records.map(r=>r.stage),['PROJECT','SELECT','PLACE','WIRE','REVIEW','CLOSE','REOPEN','CLOSE'])
  const [start,select,place,wire,review,closed,reopen,end]=data.records.map(r=>r.result)
  assert(start.project&&start.session&&reopen.session&&start.session!==reopen.session)
  for(const [i,{result}] of data.records.entries()){
    assert.equal(result.project,start.project)
    assert.equal(result.session,i<6?start.session:reopen.session)
  }
  assert.equal(review.errors,0)
  assert.equal(review.saved,true)
  assert.equal(closed.closed,true)
  assert.equal(end.closed,true)
  assert(data.input.parts.length>0)
  assert.deepEqual(select.parts,data.input.parts)
  assert.deepEqual(place.parts,data.input.parts)
  const expected=new Map<string,string[]>()
  for(const [pin,role] of Object.entries(reference.roles)){
    assert(pin&&role)
    expected.set(role,[...(expected.get(role)??[]),pin].sort())
  }
  assert(expected.size>0)
  for(const nets of [data.input.nets,wire.nets,review.nets,reopen.nets]){
    assert(Array.isArray(nets))
    const groups=new Map<string,string[]>()
    for(const n of nets){
      assert(Array.isArray(n.pins)&&n.pins.length>=2&&!groups.has(n.name))
      groups.set(n.name,[...n.pins].sort())
    }
    assert.deepEqual(groups,expected)
  }
  return {mode:'fixture',status:'offline-connectivity-only'}
}
export function verifyRun(root:string){
  assert.equal(realpathSync(root),resolve(root))
  const read=(name:string)=>{
    const file=join(root,name)
    assert(lstatSync(file).isFile())
    return readFileSync(file)
  }
  const manifest=JSON.parse(read('manifest.json').toString())
  if(manifest.mode==='live')return verifyLive(root,manifest)
  function checked(name:string){
    const bytes=read(name)
    assert.equal(bytes.length,manifest[name].bytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),manifest[name].sha256)
    return JSON.parse(bytes.toString())
  }
  return verifyFixture(checked('fixture.json'),checked('reference.json'))
}

import {readdirSync,writeFileSync} from 'node:fs'
import type {Component} from '../circuit.ts'
import type {BusLimits} from '../bus.ts'
const catalog=new Map([['SHT40-AD1B-R3','SHT40-AD1B-R3'],['HDR4','2.54-1*4'],['100nF','CC0603KRX7R9BB104'],
 ['2k','0603WAF2001T5E'],['4.7k','0603WAF4701T5E'],['10k','0603WAF1002T5E']])
export function auditSensor(parts:Component[],limits:BusLimits){
  const groups=new Map<string,string[]>(),refs=new Set<string>()
  let chips=0,headers=0,caps=0
  const conductance=new Map([['SDA',0],['SCL',0]])
  for(const {ref,spec,pins} of parts){
    assert(!refs.has(ref)&&catalog.has(spec))
    refs.add(ref)
    const ordered=Object.keys(pins).map(k=>pins[k])
    if(spec==='SHT40-AD1B-R3'){
      assert.deepEqual(pins,{1:'SDA',2:'SCL',3:'VCC',4:'GND'})
      chips++
    }else if(spec==='HDR4'){
      assert.deepEqual(pins,{1:'VCC',2:'GND',3:'SCL',4:'SDA'})
      headers++
    }else{
      assert.deepEqual(Object.keys(pins),['1','2'])
      assert(ordered.includes('VCC'))
      const line=ordered.find(n=>n!=='VCC')
      if(spec==='100nF'){assert.equal(line,'GND');caps++}
      else{
        assert(line&&conductance.has(line))
        conductance.set(line,conductance.get(line)!+1/(1000*parseFloat(spec)))
      }
    }
    for(const [n,net] of Object.entries(pins))groups.set(net,[...(groups.get(net)??[]),ref+'.'+n])
  }
  assert(chips===1&&headers===1&&caps>=1&&groups.size===4)
  assert(limits.volts>2&&limits.volts<=3.6&&limits.lowV===0.4&&limits.capPf>0&&limits.capPf<=400&&
    limits.sinkMa>0&&limits.sinkMa<=3&&limits.riseNs>0&&limits.riseNs<=1000)
  for(const g of conductance.values()){
    assert(g>0&&0.99/g>390)
    assert((limits.volts-limits.lowV)*g*1000/0.99<=limits.sinkMa)
    assert(0.8473*limits.capPf*1.01/g/1000<=limits.riseNs)
  }
  return [...groups].map(([name,pins])=>({name,pins}))
}
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex')
function canonical(v:unknown){
  return sha(JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?
    Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x))
}
function evidence(root:string){
  assert.equal(realpathSync(root),resolve(root))
  const eda=join(root,'eda')
  assert(lstatSync(eda).isDirectory()&&!lstatSync(eda).isSymbolicLink())
  const paths=['plan.json','source.pdf','generated.json','usage.json',
    ...readdirSync(eda).filter(n=>n.endsWith('.json')).sort().map(n=>'eda/'+n)]
  return Object.fromEntries(paths.map(name=>{
    const file=join(root,name)
    assert(lstatSync(file).isFile())
    const bytes=readFileSync(file)
    return [name,{bytes:bytes.length,sha256:sha(bytes)}]
  }))
}
export function sealRun(root:string){
  writeFileSync(join(root,'manifest.json'),JSON.stringify({mode:'live',files:evidence(root)}),{flag:'wx'})
}
function verifyLive(root:string,manifest:Record<string,any>){
  const files=evidence(root)
  assert.deepEqual(files,manifest.files)
  function read(name:string){
    assert(Object.hasOwn(files,name))
    const b=readFileSync(join(root,name))
    assert.equal(sha(b),files[name].sha256)
    return JSON.parse(b.toString())
  }
  const plan=read('plan.json'),generated=read('generated.json'),usage=read('usage.json')
  const {request,compiled,facts}=plan
  assert.equal(plan.rules,'sht-standard-v1')
  assert.equal(files['source.pdf'].sha256,'8db4a43f17149b76811cfb504caaeca4ef844ddc710cb9b45905c51c7ddfe3c2')
  assert.equal(facts.digest,files['source.pdf'].sha256)
  assert.deepEqual(facts.labels,{1:'SDA',2:'SCL',3:'VDD',4:'VSS'})
  assert.equal(facts.address,68)
  assert.equal(plan.usage,canonical(usage))
  const budget=usage.budget
  assert(budget.plan>=1&&budget.plan<=4&&budget.plan===budget.events.length&&budget.http>=1&&budget.http<=12)
  assert.deepEqual(JSON.parse(budget.events.at(-1).content),{parts:compiled.parts})
  const expected=auditSensor(compiled.parts,request.limits)
  const l=request.limits
  const required=['主机无上拉','四针顺序为供电、地、时钟、数据','去耦100nF','总电容'+l.capPf+'pF','上升时间'+l.riseNs+'ns',
    '灌电流'+l.sinkMa+'mA','低电平'+l.lowV+'V',l.volts+'V单电源']
  const clauses=request.goal.split(/[，,]/).map((s:string)=>s.replace(/\s|。/g,''))
  assert(clauses.length===10&&required.every(c=>clauses.includes(c))&&clauses.some((c:string)=>/^I[2²]C100kHz$/.test(c))&&
    clauses.some((c:string)=>/^(请|帮我)?设计SHT40-AD1B-R3温湿度(模块|采集小板)$/.test(c)))
  const bind={taskId:request.taskId,revision:request.revision,rules:plan.rules,approval:canonical(plan),sources:facts.digest}
  assert.deepEqual(generated.research,bind)
  assert.deepEqual(read('eda/research.json'),bind)
  assert.deepEqual(read('eda/input.json'),{design:compiled.design,wiring:compiled.wiring})
  assert.deepEqual(generated.design,compiled.design)
  assert.deepEqual(generated.wiring,compiled.wiring)
  const normalized=(nets:PinNet[])=>nets.map(n=>[n.name,...[...n.pins].sort()]).sort((a,b)=>a[0].localeCompare(b[0]))
  const verifyNets=(nets:PinNet[])=>assert.deepEqual(normalized(nets),normalized(expected))
  for(const nets of [compiled.wiring.nets,read('eda/saved.json'),read('eda/reopened.json')])verifyNets(nets)
  const project=read('eda/1-PROJECT.json').r.data
  // created reports whether a board had to be added inside the fresh project.
  assert(read('eda/1-PROJECT.json').input.fresh===true&&project.isolated===true&&project.reused===false&&project.sessionId&&project.projectId)
  const placed=new Set<string>(),components=new Set<string>()
  let page='',reviewed=false,wired=false,library=false
  const actions=Object.keys(files).filter(n=>/^eda\/\d+-/.test(n)).sort((a,b)=>parseInt(a.slice(4))-parseInt(b.slice(4)))
  assert.equal(actions.length,Object.keys(files).filter(n=>n.startsWith('eda/intent-')).length)
  for(const [i,name] of actions.entries()){
    const action=read(name),intent=read('eda/intent-'+(i+1)+'.json')
    assert.equal(name,'eda/'+(i+1)+'-'+intent.stage+'.json')
    assert.deepEqual(intent.research,bind)
    assert.deepEqual(intent.input,action.input)
    assert(action.r.ok&&intent.seq===i+1&&!reviewed)
    if(i){
      page||=intent.page
      assert(page&&intent.page===page&&intent.id===project.sessionId&&intent.uuid===project.projectId)
    }
    const d=action.r.data
    switch(intent.stage){
      case 'PROJECT':assert(i===0);break
      case 'SEARCH':assert(!library);break
      case 'FOOTPRINT':
        assert(!library)
        for(const p of compiled.parts){
          const hit=d.details.filter((h:Record<string,unknown>)=>h.deviceName===catalog.get(p.spec))
          assert(hit.length===1&&hit[0].libraryKind==='official'&&hit[0].footprintUuid&&d.usable.includes(hit[0].lcsc))
          assert.equal(hit[0].pads,Object.keys(p.pins).length+Number(p.spec===facts.model))
        }
        library=true
        break
      case 'PLACE':{
        assert(library&&!wired&&d.componentId&&!components.has(d.componentId)&&!placed.has(d.designator))
        const part=compiled.parts.find((p:Component)=>p.ref===d.designator)
        assert(part&&catalog.get(part.spec)===d.deviceName&&action.input.lcsc===d.lcsc)
        const labels=part.spec===facts.model?['SDA','SCL','VDD','VSS','EP']:Object.keys(part.pins)
        assert.deepEqual(d.pins.map((p:Record<string,string>)=>p.number+':'+p.name).sort(),labels.map((v,i)=>(i+1)+':'+v))
        placed.add(d.designator)
        components.add(d.componentId)
        break
      }
      case 'WIRE':
        assert(!wired&&placed.size===compiled.parts.length&&d.wiringVerified&&!d.issues?.length)
        verifyNets(action.input.nets)
        assert.deepEqual(d.floatingPins,{total:1,sample:[compiled.parts.find((p:Component)=>p.spec===facts.model).ref+'.5:EP']})
        wired=true
        break
      case 'SCH_REVIEW':
        assert(wired&&d.verdict==='pass'&&d.schematic.erc.errors===0&&d.schematic.erc.warnings===0&&d.schematic.singlePinNets.length===0)
        assert.equal(d.schematic.components,placed.size)
        reviewed=true
        break
      default:throw Error('未知动作')
    }
  }
  assert(reviewed)
  const first=read('eda/closed-'+actions.length+'.json'),last=read('eda/closed-'+(actions.length+1)+'.json')
  assert(first.uuid===project.projectId&&last.uuid===first.uuid&&first.id===project.sessionId&&last.id&&last.id!==first.id)
  return {mode:'live',status:'VERIFIED',parts:placed.size,nets:expected.length,closed:2}
}
