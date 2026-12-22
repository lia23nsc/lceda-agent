import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {f103Knowledge} from '../src/agents/f103.ts'
import {sensor} from '../src/agents/sht40.ts'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import type {Datum} from '../src/agents/research/fact.ts'
import {checkPowerTree} from '../src/agents/research/power-tree.ts'
import {controllerIdentity,controllerResources} from '../src/agents/research/resource-evidence.ts'
import {shtDigest} from '../src/agents/research/review.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'
import type {SystemMatch} from '../src/agents/research/system-library.ts'
import {checkSystemPower,type SystemPowerInput} from '../src/agents/research/system-power.ts'

const rail='VDD_SYS',ground='GND',range={minMv:3200,maxMv:3400}
const supply={ref:'J8',rail,...range,limitMa:40}
const mode={clock:'HSI',heater:false,i2cHz:100000,swd:true,busCapPf:100} as const

test('缺少经核准的原厂资料时不能仅凭声明启用芯片规则',()=>{
  const pdf=Buffer.from('%PDF-1.7\n%%EOF')
  const r=checkSystemPower({controllerPdf:pdf,sensorPdf:pdf,supply,mode} as SystemPowerInput)
  assert(!r.ok&&r.issues[0].code==='SOURCE_UNVERIFIED')
})

test('库件可证明电容容量和耐压，不能替代 IC 的原厂供电依据',()=>{
  const d=<T>(value:T,id='doc'):Datum<T>=>({fact:{source:'rule',value},evidenceIds:[id]})
  const base=(ref:string)=>({ref,rail,pin:d(['1']),groundPin:d(['2'])})
  const tree={ambientC:d(20),regulators:[],pins:{'J1.1':rail,'J1.2':ground,'U1.1':rail,'U1.2':ground,'C1.1':rail,'C1.2':ground},
    sources:[{...base('J1'),minMv:d(3200),maxMv:d(3400),limitMa:d(10)}],
    loads:[{...base('U1'),minMv:d(2700),maxMv:d(3600),loadMa:d(1),count:d(1),bypassNf:d(100)}],
    caps:[{...base('C1'),nf:d(100,'cap'),ratedMv:d(6300,'cap')}]}
  const review=()=>checkPowerTree(tree,new Map([['doc','manufacturer'],['cap','library']]))
  assert(review().ok)
  tree.loads[0].maxMv=d(3600,'cap')
  assert(!review().ok)
})

// The reviewed PDFs are supplied outside Git. All fixture library identities are synthetic.
if(process.env.LCEDA_ST_REVIEWED_PDF&&process.env.LCEDA_SHT_REVIEWED_PDF){
  const controllerPdf=readFileSync(process.env.LCEDA_ST_REVIEWED_PDF),sensorPdf=readFileSync(process.env.LCEDA_SHT_REVIEWED_PDF)
  function example(ep=true,change:Record<string,string>={}):SystemPowerInput{
    const port=(name:string,start:number,count:number)=>Array.from({length:count},(_,i)=>name+(i+start))
    const labels=['VBAT','PC13-TAMPER-RTC','PC14-OSC32_IN','PC15-OSC32_OUT','PD0-OSC_IN','PD1-OSC_OUT',
      'NRST','VSSA','VDDA','PA0-WKUP',...port('PA',1,7),...port('PB',0,3),'PB10','PB11','VSS_1','VDD_1',
      ...port('PB',12,4),...port('PA',8,6),'VSS_2','VDD_2','PA14','PA15',...port('PB',3,5),'BOOT0','PB8','PB9','VSS_3','VDD_3']
    const pins=(names:string[])=>names.map((name,i)=>({number:String(i+1),name}))
    const rx={lowMv:900,highMv:2400,maxMv:3400},tx={lowMv:400,highMv:2800,maxMv:3400}
    const r=controllerResources({pdf:controllerPdf,ref:'U3',id:'K1',rail:range,nets:{power:rail,ground,reset:'RST',boot:'MODE'},
      actual:{identity:controllerIdentity,pins:pins(labels),evidenceIds:['library']},requests:[
        {id:'DBG',kind:'SWD',signals:{SWDIO:{net:'DIO',peer:{mode:'bidir',rx,tx}},SWCLK:{net:'CLK',peer:{mode:'out',tx}}},evidenceIds:['port']},
        {id:'HUM',kind:'I2C',signals:{SCL:{net:'BUS_CLK',peer:{mode:'in',rx}},SDA:{net:'BUS_DAT',peer:{mode:'od',rx,volMv:400}}},
          pullup:range,evidenceIds:['sensor']}]},new Map([['library','library'],['port','derived'],['sensor','manufacturer']]))
    assert(r.ok)
    const {allocation}=r.value,candidates=[allocation.candidate],parts=[structuredClone(allocation.part)]
    const library=new Map<string,SystemMatch>()
    const frozen=(ref:string)=>({libraryUuid:'public',deviceUuid:'d'+ref,symbolUuid:'s'+ref,footprintUuid:'f'+ref,lcsc:'C90'+(library.size+1)})
    library.set('U3',{...frozen('U3'),...controllerIdentity,pins:pins(labels),pads:labels.length,kind:'controller',sha256:f103Knowledge.sha256})
    function add(ref:string,nets:string[],rating?:SupportMatch['rating']){
      const id='K'+(library.size+1),meta=frozen(ref),source=rating?meta.deviceUuid:shtDigest
      const identity=rating?{manufacturer:'Test',mpn:'PART'+ref,package:'demo'}:{manufacturer:'Sensirion',mpn:sensor.model,package:'DFN'}
      const physical=pins(rating?nets.map((_,i)=>String(i+1)):[...Object.values(sensor.labels),...(ep?['EP']:[])])
      const base={...meta,...identity,pins:physical,pads:physical.length}
      library.set(ref,rating?{...base,rating}:{...base,kind:'sensor',sha256:source})
      const values=nets.map((n,i)=>change[ref+'.'+(i+1)]??n)
      const candidate:Candidate={id,identity,source,query:identity.mpn,purpose:'采集',pins:physical.map(({number,name},i)=>({
        number,label:name,role:'passive',policy:values[i]==='NC'?'must-open':'connect',evidenceIds:[source]}))}
      candidates.push(candidate)
      parts.push({ref,spec:id,pins:Object.fromEntries(values.map((v,i)=>[i+1,v]))})
    }
    const lib={source:'library',description:'test'} as const
    add('U8',['BUS_DAT','BUS_CLK',rail,ground,...(ep?['NC']:[])])
    for(const [ref,nets] of [['J8',[rail,ground]],['J3',['CLK',rail,ground,'DIO','RST']]] as const)
      add(ref,[...nets],{...lib,kind:'header',pitchMm:2.54,count:nets.length,ratedMa:100,ratedMv:null})
    for(const [ref,net] of [['R2','BUS_CLK'],['R8','BUS_DAT'],['R9','MODE']])
      add(ref,[net,net==='MODE'?ground:rail],{...lib,kind:'resistor',ohm:10000,tolerancePct:1,ratedMw:100,ratedMv:50000})
    for(const [i,nf] of [100,100,100,4700,10,1000,100,100].entries())
      add('C'+(i+1),[ground,i===7?'RST':rail],{...lib,kind:'bypass',nf,ratedMv:6300,tolerancePct:10,dielectric:'X7R'})
    const compiled=compileProposal({parts},{candidates,check:()=>({ok:true,value:true,warnings:[]})})
    assert(compiled.ok,JSON.stringify(compiled.ok?null:compiled.issues))
    return {design:{compiled:compiled.value,library},allocation,controllerPdf,sensorPdf,supply:{...supply},mode:{...mode},budgetByRef:{U3:30,J3:0}}
  }
  test('复核原厂资料，按同域电源计流，保留实物来源并排除 NRST 电容，兼容有无 EP',()=>{
    for(const ep of [true,false]){
      const r=checkSystemPower(example(ep))
      assert(r.ok,JSON.stringify(r.ok?null:r.issues))
      const {evidence,budget,tree}=r.value
      assert.equal(tree.loads.find(l=>l.ref==='U3')?.pin.fact.value?.length,5)
      assert.equal(budget.caps.length,7);assert(!budget.caps.includes('C8'))
      assert(Math.abs(budget.rails[0].loadMa-(30+0.5+3*3400/9900))<1e-8)
      assert(evidence.some(e=>e.kind==='user'&&e.raw==='30'))
      assert(evidence.some(e=>e.kind==='library'&&e.id==='dC7'))
      for(const [documentId,page] of [[shtDigest,9],[shtDigest,3],[shtDigest,17],[f103Knowledge.sha256,36],[f103Knowledge.sha256,67],[f103Knowledge.sha256,68]])
        assert(evidence.some(e=>e.kind==='manufacturer'&&e.documentId===documentId&&e.page===page&&e.locator))
      assert(r.warnings.some(w=>w.message.includes('HSI'))&&r.warnings.some(w=>w.message.includes('耐压')))
      const boot=r.warnings.find(w=>w.message.includes('BOOT0'))
      assert(boot?.path==='/parts/R9'&&boot.evidenceIds.includes('dR9')&&boot.message.includes('实测'))
      assert(evidence.some(e=>boot.evidenceIds.includes(e.id)&&e.page===61&&e.locator==='Table 36'))
    }
  })
  test('电源总预算宽裕时仍须限制经过主控的电流，不能将绝对最大值当作稳态预算',()=>{
    const x=example()
    x.supply.limitMa=200
    Object.assign((x.design.library.get('J8') as SupportMatch).rating,{ratedMa:500})
    x.budgetByRef!.U3=149.9
    const r=checkSystemPower(x)
    assert(!r.ok&&r.issues[0].code==='ELECTRICAL')
  })
  test('EP 接地、复位错接或复位电容充作旁路、总线错接或漏上拉均阻塞',()=>{
    for(const [pin,net] of [['U8.5',ground],['C8.2',rail],['C8.1',rail],['C1.2','RST'],['C7.2','BUS_DAT'],
      ['U8.2','BUS_DAT'],['R8.1','BUS_CLK'],['R9.2',rail],['J3.2','RST'],['J8.1','RST']]){
      const result=checkSystemPower(example(true,{[pin]:net}))
      assert(!result.ok,pin+' → '+net)
    }
  })
  test('外供和接口需明确预算，用户不能削减原厂上限，核实工作条件、证据、实物及 RC 上升时间',()=>{
    const edits:((x:SystemPowerInput)=>unknown)[]=[x=>x.budgetByRef=undefined,x=>delete x.budgetByRef!.J3,
      x=>x.budgetByRef!.U8=0.4,x=>x.budgetByRef!.J3=12,x=>x.budgetByRef!.U3=0,x=>x.budgetByRef!.U33=2,
      x=>x.supply.limitMa=31,x=>x.supply.maxMv=3600,x=>x.supply.minMv=2700,x=>x.supply.ref='J3',
      x=>x.mode.swd=false,x=>x.mode.busCapPf=120,x=>x.mode.busCapPf=NaN,x=>Object.assign(x.mode,{heater:true}),
      x=>x.sensorPdf=x.controllerPdf,x=>x.allocation.part.pins[1]='GND',x=>x.design.compiled.mapping.get('U8')!.source='bad',
      x=>x.design.compiled.mapping.get('R2')!.pins[1].evidenceIds=['fake'],x=>Object.assign(x.design.library.get('U3')!,{sha256:shtDigest}),
      x=>Object.assign((x.design.library.get('C8') as SupportMatch).rating,{nf:10}),
      x=>Object.assign((x.design.library.get('C8') as SupportMatch).rating,{ratedMv:3300}),
      x=>Object.assign((x.design.library.get('R2') as SupportMatch).rating,{ohm:390})]
    for(const edit of edits){
      const x=example();edit(x)
      assert(!checkSystemPower(x).ok,String(edit))
    }
    const x=example();delete x.mode.busCapPf
    const r=checkSystemPower(x)
    assert(r.ok&&r.warnings.some(w=>w.message.includes('上升时间')))
  })
}
