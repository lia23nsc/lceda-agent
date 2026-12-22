import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {f103Knowledge} from '../src/agents/f103.ts'
import type {EvidenceIndex} from '../src/agents/research/fact.ts'
import {controllerResources,type ControllerInput} from '../src/agents/research/resource-evidence.ts'

const index:EvidenceIndex=new Map([['library','library'],['sensor','manufacturer'],['port','derived'],['lock','user']])
const rx={lowMv:900,highMv:2400,maxMv:3400},tx={lowMv:400,highMv:2800,maxMv:3400}
const input={mode:'in',rx} as const,output={mode:'out',tx} as const
function sample(pdf:Buffer):ControllerInput{
  const port=(name:string,start:number,count:number)=>Array.from({length:count},(_,i)=>name+(i+start))
  const labels=['VBAT','PC13-TAMPER-RTC','PC14-OSC32_IN','PC15-OSC32_OUT','PD0-OSC_IN','PD1-OSC_OUT',
    'NRST','VSSA','VDDA','PA0-WKUP',...port('PA',1,7),...port('PB',0,3),'PB10','PB11','VSS_1','VDD_1',
    ...port('PB',12,4),...port('PA',8,6),'VSS_2','VDD_2','PA14','PA15',...port('PB',3,5),'BOOT0','PB8','PB9','VSS_3','VDD_3']
  const rail={minMv:3200,maxMv:3400}
  return {pdf,ref:'U4',id:'K4',actual:{evidenceIds:['library'],identity:{manufacturer:'STMicroelectronics',mpn:f103Knowledge.model,package:'LQFP48'},
    pins:labels.map((name,i)=>({number:String(i+1),name}))},rail,nets:{power:'3V3',ground:'GND',boot:'START',reset:'RESET'},requests:[
    {id:'DBG',kind:'SWD',signals:{SWDIO:{net:'DIO',peer:{mode:'bidir',rx,tx}},SWCLK:{net:'CLK',peer:output}},evidenceIds:['port']},
    {id:'TH',kind:'I2C',signals:{SCL:{net:'SCL',peer:input},SDA:{net:'SDA',peer:{mode:'od',rx,volMv:400}}},pullup:{...rail},evidenceIds:['sensor']},
    {id:'LOG',kind:'UART',signals:{TX:{net:'LOG_TX',peer:input},RX:{net:'LOG_RX',peer:output}},evidenceIds:['port']},
    {id:'VIN',kind:'ADC',signals:{IN:{net:'IN',peer:{mode:'analog-out',minMv:0,maxMv:3100}}},evidenceIds:['port']}
  ]}
}
function blocked(pdf:Buffer,edit:(x:ControllerInput)=>void,code:string){
  const x=sample(pdf);edit(x)
  const r=controllerResources(x,index)
  assert(!r.ok&&!('value' in r)&&r.issues[0].code===code,String(edit))
}

test('主控身份、完整脚表、附加别名或手册散列不符即阻塞',()=>{
  const pdf=Buffer.from('%PDF-1.7\n%%EOF')
  blocked(pdf,x=>x.actual.identity.package='UFQFPN48','IDENTITY_MISMATCH')
  blocked(pdf,x=>x.actual.identity.mpn+='TR','IDENTITY_MISMATCH')
  blocked(pdf,x=>x.actual.identity.manufacturer='Other','IDENTITY_MISMATCH')
  blocked(pdf,x=>x.actual.pins.pop(),'PIN_MISMATCH')
  blocked(pdf,x=>x.actual.pins[4].name='PD1-OSC_IN','PIN_MISMATCH')
  blocked(pdf,x=>x.actual.pins[41].name='PB6/USART1_TX','PIN_MISMATCH')
  blocked(pdf,x=>x.actual.pins[1].number='3','PIN_MISMATCH')
  blocked(pdf,x=>x.actual.pins[11].name='PA3','PIN_MISMATCH')
  blocked(pdf,x=>x.actual.pins.reverse(),'SOURCE_UNVERIFIED')
})

// Optional replay uses an explicitly supplied, authorized local PDF. No download or Git fixture.
if(process.env.LCEDA_ST_REVIEWED_PDF){
  const pdf=readFileSync(process.env.LCEDA_ST_REVIEWED_PDF)
  test('复核 DS5319 表 5 和 36/37/47 后按角色分配，电源、调试与外设均可回溯',()=>{
    const x=sample(pdf)
    const result=controllerResources(x,index)
    assert(result.ok)
    const {resources,allocation,evidence}=result.value
    assert.deepEqual(allocation.assignments.map(a=>a.instance).sort(),['ADC1_IN0','I2C1','SWD','USART1'])
    const {pins}=allocation.part
    assert.deepEqual([pins[1],pins[8],pins[9],pins[10],pins[30],pins[31],pins[34],pins[37],pins[42],pins[43],pins[44]],
      ['3V3','GND','3V3','IN','LOG_TX','LOG_RX','DIO','CLK','SCL','SDA','START'])
    assert.deepEqual([pins[5],pins[6],pins[20],pins[45]],['NC','NC','NC','NC'])
    assert.equal(resources.candidate.pins.length,48)
    assert.equal(evidence.find(e=>e.field==='pins/42')?.page,32)
    assert(evidence.every(e=>e.documentId===f103Knowledge.sha256&&e.locator&&e.page))
    assert(allocation.assignments.every(a=>a.evidenceIds.every(id=>result.value.index.has(id))))
    assert.equal(index.size,4)
    x.actual.pins.reverse()
    assert.deepEqual(controllerResources(x,index),result)
    x.requests[1].lock={instance:'I2C2',evidenceIds:['lock']}
    const second=controllerResources(x,index)
    assert(second.ok&&second.value.allocation.part.pins[21]==='SCL'&&second.value.allocation.part.pins[22]==='SDA')
  })
  test('未核准重映射、调试缺失、不同电源、输出不足和 ADC 越界不得分配',()=>{
    blocked(pdf,x=>x.requests[1].lock={pins:{SCL:'45'},evidenceIds:['lock']},'PIN_MISMATCH')
    blocked(pdf,x=>x.requests.shift(),'PIN_MISMATCH')
    blocked(pdf,x=>x.rail.maxMv=3600,'ELECTRICAL')
    blocked(pdf,x=>x.requests[1].pullup!.maxMv=3300,'ELECTRICAL')
    blocked(pdf,x=>x.requests[2].signals.TX.peer={mode:'in',rx:{...rx,highMv:2801}},'ELECTRICAL')
    blocked(pdf,x=>x.requests[3].signals.IN.peer={mode:'analog-out',minMv:0,maxMv:3201},'ELECTRICAL')
    blocked(pdf,x=>x.actual.evidenceIds=['port'],'SOURCE_UNVERIFIED')
    blocked(pdf,x=>x.requests[0].evidenceIds=['guess'],'SOURCE_UNVERIFIED')
    blocked(pdf,x=>x.requests[1].evidenceIds=[f103Knowledge.sha256+'/rx'],'SOURCE_UNVERIFIED')
    blocked(pdf,x=>x.requests[2].lock={instance:'USART1',evidenceIds:[f103Knowledge.sha256+'/pins/30']},'SOURCE_UNVERIFIED')
    blocked(pdf,x=>Object.assign(x,{routes:[]}),'INPUT_INVALID')
  })
}
