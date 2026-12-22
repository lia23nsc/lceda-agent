import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {f103Knowledge} from '../src/agents/f103.ts'
import {sensor} from '../src/agents/sht40.ts'
import {controllerIdentity} from '../src/agents/research/resource-evidence.ts'
import {shtDigest} from '../src/agents/research/review.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'
import {compileSystem,systemSpecs,type SystemRequest} from '../src/agents/research/system-compile.ts'
import type {SystemMatch} from '../src/agents/research/system-library.ts'

function request():SystemRequest{
  return {supply:{minMv:3200,maxMv:3400,limitMa:50},controllerMa:30,pullupOhm:4700,bootOhm:10000,
    mode:{clock:'HSI',boot:'flash',heater:false,swd:true,i2cHz:100000,i2c:'auto',busCapPf:100},
    debug:{loadMa:0,rx:{lowMv:900,highMv:2400,maxMv:3400},tx:{lowMv:400,highMv:2800,maxMv:3400}},
    ports:{pitchMm:2.54,power:['VCC','GND'],reset:['NRST','GND'],debug:['VCC','SWDIO','SWCLK','GND']}}
}

const missing={controller:Buffer.alloc(0),sensor:Buffer.alloc(0)}
test('查库前拒绝缺参数、预制脚号网表、错误端口和未审核工作模式',()=>{
  const edits:((q:SystemRequest)=>unknown)[]=[q=>Object.assign(q,{pins:{1:'VCC'}}),q=>Object.assign(q.mode,{heater:true}),
    q=>Object.assign(q.mode,{clock:'HSE'}),q=>Object.assign(q.mode,{boot:'rom'}),q=>Object.assign(q.mode,{i2c:'I2C3'}),
    q=>q.mode.busCapPf=NaN,q=>q.controllerMa=0,q=>q.debug.loadMa=-1,q=>q.debug.tx.highMv=0,
    q=>q.ports.power=['VCC','VCC'],q=>q.ports.reset=['VCC','GND'],q=>q.ports.debug.pop(),
    q=>q.ports.pitchMm=0,q=>q.supply.limitMa=0,q=>q.bootOhm=0,q=>q.pullupOhm=Infinity]
  for(const edit of edits){
    const q=request();edit(q)
    const r=systemSpecs(q,missing)
    assert(!r.ok&&r.issues[0].path.startsWith('/request'),String(edit))
  }
  const a=compileSystem({request:request(),documents:missing,library:[],nets:[]} as Parameters<typeof compileSystem>[0])
  assert(!a.ok&&a.issues[0].code==='INPUT_INVALID')
  const b=systemSpecs(request(),missing)
  assert(!b.ok&&b.issues[0].code==='SOURCE_UNVERIFIED')
})

// Raw documents stay outside Git, identifiers and ratings below are test data.
if(process.env.LCEDA_ST_REVIEWED_PDF&&process.env.LCEDA_SHT_REVIEWED_PDF){
  const documents={controller:readFileSync(process.env.LCEDA_ST_REVIEWED_PDF),sensor:readFileSync(process.env.LCEDA_SHT_REVIEWED_PDF)}
  function fixture(ep=true){
    const port=(name:string,n:number,count:number)=>Array.from({length:count},(_,i)=>name+(i+n))
    const labels=['VBAT','PC13-TAMPER-RTC','PC14-OSC32_IN','PC15-OSC32_OUT','PD0-OSC_IN','PD1-OSC_OUT',
      'NRST','VSSA','VDDA','PA0-WKUP',...port('PA',1,7),...port('PB',0,3),'PB10','PB11','VSS_1','VDD_1',
      ...port('PB',12,4),...port('PA',8,6),'VSS_2','VDD_2','PA14','PA15',...port('PB',3,5),'BOOT0','PB8','PB9','VSS_3','VDD_3']
    const item=(id:number,names:string[])=>({libraryUuid:'official',deviceUuid:'d'+id,symbolUuid:'s'+id,footprintUuid:'f'+id,
      lcsc:'C900'+id,pads:names.length,pins:names.map((name,i)=>({name,number:String(i+1)})).reverse()})
    const library:SystemMatch[]=[{...item(1,labels),...controllerIdentity,kind:'controller',sha256:f103Knowledge.sha256},
      {...item(2,[...Object.values(sensor.labels),...(ep?['EP']:[])]),kind:'sensor',sha256:shtDigest,
        manufacturer:'Sensirion',mpn:sensor.model,package:'DFN'}]
    function add(rating:SupportMatch['rating']){
      const count=rating.kind==='header'?rating.count:2
      library.push({...item(library.length+1,port('',1,count)),rating,mpn:'PART'+library.length,manufacturer:'Test',package:'demo'})
    }
    const origin={source:'library',description:'fixture'} as const
    for(const count of [2,4])add({...origin,kind:'header',pitchMm:2.54,count,ratedMa:200,ratedMv:null})
    for(const nf of [10,100,1000,4700])add({...origin,kind:'bypass',nf,ratedMv:6300,tolerancePct:10,dielectric:'X7R'})
    for(const ohm of [4700,10000])add({...origin,kind:'resistor',ohm,tolerancePct:1,ratedMw:100,ratedMv:50000})
    return {request:request(),documents:{...documents},library}
  }

  test('按需求产生去重后的库查询，选件、供电上限与端口间距随输入变化',()=>{
    const q=request(),first=systemSpecs(q,documents)
    assert(first.ok&&first.value.length===10)
    q.pullupOhm=q.bootOhm;q.supply.maxMv=3500;q.ports.pitchMm=2
    const r=systemSpecs(q,documents)
    assert(r.ok&&r.value.length===9)
    assert(r.value.every(s=>!('supplyV' in s)||s.supplyV===3.5))
    assert(r.value.every(s=>s.kind!=='header'||s.pitchMm===2))
    const a=fixture()
    a.library.push(structuredClone(a.library[2]))
    assert(compileSystem(a).ok)
  })

  test('PCB 编译复核四盘实物身份与图 17 几何，选型证据、网表和电源均指向该订货号',()=>{
    const mpn='SHT41-AD1B-R2',input={...fixture(false),requirePcb:true as const},d=input.library[1]
    const pads=[[-27.56,15.75],[-27.56,-15.75],[27.56,-15.75],[27.56,15.75]]
      .map(([x,y],i)=>({num:String(i+1),x,y,w:19.685,h:11.811}))
    const land={mpn,footprintUuid:d.footprintUuid,pads}
    assert(!compileSystem({...fixture(),requirePcb:true}).ok)
    assert(!compileSystem(input).ok)
    Object.assign(d,{mpn,land})
    const r=compileSystem(input)
    assert(r.ok,JSON.stringify(r.ok?null:r.issues))
    const {design,evidence,power}=r.value
    assert.equal(design.library.get('U2')?.mpn,mpn)
    assert.equal(design.compiled.plan.parts.find(p=>p.ref==='U2')?.query,mpn)
    assert.deepEqual(design.compiled.parts.find(p=>p.ref==='U2')?.pins,{1:'SDA',2:'SCL',3:'VCC',4:'GND'})
    assert.equal(power.tree.loads.find(l=>l.ref==='U2')?.loadMa.fact.value,0.5)
    for(const page of [3,4,6,9,16,17,22])assert(evidence.some(e=>e.documentId===shtDigest&&e.page===page&&
      (e.raw.includes(mpn)||e.conditions.includes(mpn))),String(page))
    assert(evidence.some(e=>e.page===22&&e.raw.includes('3.000.466')&&e.raw.includes('0x44')))
    assert(!JSON.stringify(evidence).includes(sensor.model))
    for(const change of [{mpn:sensor.model},{mpn:'SHT41-AD1B-R3'},{manufacturer:'Test'},
      {footprintUuid:'other'},{land:undefined},{land:{...land,mpn:sensor.model}},{land:{...land,pads:[...pads,pads[0]]}}]){
      const bad=structuredClone(input.library);Object.assign(bad[1],change)
      assert(!compileSystem({...input,library:bad}).ok,JSON.stringify(change))
    }
    pads[1].w+=1
    assert(!compileSystem(input).ok)
  })

  test('缺额定值、错脚、身份冲突、错资料、电平不兼容及电流或总线超限均无可写结果',()=>{
    const edits:((x:ReturnType<typeof fixture>)=>unknown)[]=[x=>x.documents.sensor=x.documents.controller,
      x=>x.library.pop(),x=>x.library[0].pins[20].name='ALT',x=>x.library[1].pins[0].name='GND',
      x=>x.library[1].pins[1].name='SDA',x=>x.library[2].pins[1].number='3',x=>x.library[1].deviceUuid=x.library[0].deviceUuid,
      x=>x.library[2].symbolUuid='',x=>x.library[3].libraryUuid='other',x=>Object.assign(x.library[1],{sha256:'bad'}),
      x=>x.library.push({...x.library[2],deviceUuid:'other',mpn:'other',lcsc:'C99999'}),
      x=>Object.assign((x.library[6] as SupportMatch).rating,{ratedMv:3300}),
      x=>Object.assign((x.library[7] as SupportMatch).rating,{dielectric:''}),
      x=>Object.assign((x.library[8] as SupportMatch).rating,{ratedMw:0}),x=>x.request.supply.limitMa=32,
      x=>x.request.debug.loadMa=30,x=>x.request.debug.rx.maxMv=3300,x=>x.request.debug.tx.lowMv=1200,
      x=>x.request.mode.busCapPf=300,x=>x.request.pullupOhm=2200]
    for(const edit of edits){
      const input=fixture();edit(input)
      const r=compileSystem(input)
      assert(!r.ok&&!('value' in r),String(edit))
    }
  })

  test('模型只能在未锁定实例时提议可用总线，不能伪造用户锁定依据',()=>{
    const input=fixture()
    const r=compileSystem(input,'I2C2')
    assert(r.ok)
    const bus=r.value.allocation.assignments.find(a=>a.kind==='I2C')!
    assert.equal(bus.instance,'I2C2')
    assert(!bus.evidenceIds.includes('user/i2c'))
    const choice=r.value.evidence.find(e=>e.field==='i2c')!
    assert(choice.kind==='derived'&&bus.evidenceIds.includes(choice.id)&&choice.inputs.length>0)
    assert(!compileSystem(input,'I2C3' as 'I2C1').ok)
    input.request.mode.i2c='I2C1'
    assert(!compileSystem(input,'I2C2').ok)
  })

  test('资料驱动分配和供电检查后各模块完整覆盖，切换 I2C 及排针次序可重编译，EP 独立悬空',()=>{
    for(const ep of [true,false]){
      const input=fixture(ep),q=input.request
      if(!ep){
        q.mode.i2c='I2C2';input.library.reverse()
        q.ports.debug.reverse();q.ports.power.reverse();q.ports.reset.reverse()
      }
      const r=compileSystem(input)
      assert(r.ok,JSON.stringify(r.ok?null:r.issues))
      const {design,modules,power,allocation,evidence}=r.value
      const {parts,wiring}=design.compiled,find=(ref:string)=>parts.find(p=>p.ref===ref)!.pins
      assert.equal(parts.length,16);assert.equal(design.library.size,16)
      assert.equal(wiring.nets.length,8);assert.equal(wiring.unused.includes('U2.5'),ep)
      assert.equal(r.warnings.some(w=>w.code==='PAD_REVIEW'),ep)
      for(const [ref,nets] of [['J1',q.ports.power],['J2',q.ports.debug],['J3',q.ports.reset]] as const)
        assert.deepEqual(Object.values(find(ref)),nets)
      for(const [name,net] of [['BOOT0','BOOT0'],['NRST','NRST'],['PA13','SWDIO'],['PA14','SWCLK'],
        [ep?'PB6':'PB10','SCL'],[ep?'PB7':'PB11','SDA']]){
        const pin=design.library.get('U1')!.pins.find(p=>p.name===name)!
        assert.equal(find('U1')[pin.number],net)
      }
      assert.equal(allocation.assignments.find(a=>a.kind==='I2C')?.instance,ep?'I2C1':'I2C2')
      for(const id of allocation.assignments.flatMap(a=>a.evidenceIds))assert(evidence.some(e=>e.id===id),id)
      assert.equal(power.budget.caps.length,7)
      assert(r.warnings.some(w=>w.message.includes('HSI')))
      assert.equal(design.compiled.plan.parts.filter(p=>/VDD_\d/.test(p.purpose)).length,4)
      assert.equal(new Set(modules.map(m=>m.id)).size,4)
      assert.deepEqual(modules.flatMap(m=>m.refs).sort(),parts.map(p=>p.ref).sort())
      input.library[0].mpn='MUTATED'
      assert(![...design.library.values()].some(d=>d.mpn==='MUTATED'))
    }
  })
}
