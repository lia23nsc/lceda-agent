import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal} from '../src/agents/research/compile.ts'
import type {EvidenceIndex} from '../src/agents/research/fact.ts'
import {allocatePins,type PinResources} from '../src/agents/research/pin-resources.ts'

const index:EvidenceIndex=new Map([['table','manufacturer'],['mux','manufacturer'],['lib','library'],
  ['external','manufacturer'],['user','user'],['guess','assumption']])
const rx={highMv:2000,lowMv:800,maxMv:3600},tx={highMv:2700,lowMv:400,maxMv:3300}
const input={mode:'in',rx} as const,output={mode:'out',tx} as const,io={mode:'bidir',rx,tx} as const
const drain={mode:'od',rx,volMv:400} as const
function sample():PinResources{
  const identity={manufacturer:'Fixture',mpn:'MCU',package:'QFP20'}
  const labels=['VDD','VSS','VDD','BOOT','NRST','OSC_IN','OSC_OUT','P0','P1','P2','P3','P4','P5','P6','P7','P8','P9','PA','PB','PC']
  const roles=['power','ground','power','boot','reset','clock','clock']
  const pins=labels.map((label,i)=>({label,number:String(i+1),role:roles[i]??'io',evidenceIds:['table'],
    policy:i<7?'connect' as const:'allowed-open' as const}))
  const source='doc-v1',evidenceIds=['mux']
  const base={source,evidenceIds,mux:{}}
  return structuredClone<PinResources>({ref:'U7',candidate:{id:'K1',identity,source,pins,purpose:'主控',query:'MCU'},
    actual:{identity:{...identity},evidenceIds:['lib'],pins:pins.map(({number,label})=>({number,name:label}))},
    fixed:['VCC','GND','VCC','BOOT','NRST','OSC_IN','OSC_OUT'].map((net,i)=>({pin:String(i+1),net,evidenceIds:['table']})),
    routes:[
      {...base,kind:'I2C',instance:'I2C1',group:'A',signals:{SCL:{pin:'8',io:drain},SDA:{pin:'9',io:drain}}},
      {...base,kind:'I2C',instance:'I2C1',group:'B',signals:{SCL:{pin:'10',io:drain},SDA:{pin:'11',io:drain}}},
      {...base,kind:'UART',instance:'UART1',group:'A',signals:{TX:{pin:'8',io:output},RX:{pin:'12',io:input}}},
      {...base,kind:'UART',instance:'UART1',group:'B',signals:{TX:{pin:'8',io:output},RX:{pin:'13',io:input}}},
      {...base,kind:'SWD',instance:'DEBUG',group:'A',signals:{SWDIO:{pin:'14',io},SWCLK:{pin:'15',io:input}}},
      {...base,kind:'ADC',instance:'ADC1_CH2',group:'A',signals:{IN:{pin:'16',io:{mode:'analog-in',minMv:0,maxMv:3300}}}}
    ],requests:[
      {id:'BUS',kind:'I2C',signals:{SCL:{net:'CLK',peer:drain},SDA:{net:'DATA',peer:drain}},pullup:{minMv:3200,maxMv:3400},evidenceIds:['external']},
      {id:'LOG',kind:'UART',signals:{TX:{net:'LOG_TX',peer:input},RX:{net:'LOG_RX',peer:output}},evidenceIds:['external']},
      {id:'DBG',kind:'SWD',signals:{SWDIO:{net:'DIO',peer:io},SWCLK:{net:'DCLK',peer:output}},evidenceIds:['external']},
      {id:'SENSE',kind:'ADC',signals:{IN:{net:'SENSE',peer:{mode:'analog-out',minMv:100,maxMv:3000}}},evidenceIds:['external']}
    ]})
}

function blocked(change:(x:PinResources)=>void,code?:string){
  const x=sample();change(x)
  const r=allocatePins(x,index)
  assert(!r.ok&&!('value' in r),String(change))
  assert(r.issues.some(i=>i.path.startsWith('/')&&(!code||i.code===code)),String(change))
  return r.issues
}

test('无真实脚表、换封装、重复脚号、残缺映射和未核准复用不得分配',()=>{
  blocked(x=>x.actual.pins=[],'PIN_MISMATCH')
  blocked(x=>x.actual.identity.package='BGA','IDENTITY_MISMATCH')
  blocked(x=>x.actual.pins[14].name='OTHER','PIN_MISMATCH')
  blocked(x=>x.candidate.pins[1].number='1')
  blocked(x=>x.candidate.pins[2].policy='pad-review')
  blocked(x=>x.actual.evidenceIds=['table'])
  blocked(x=>x.candidate.pins[0].evidenceIds=['missing'])
  blocked(x=>x.routes[0].source='doc-v2')
  blocked(x=>x.routes[0].evidenceIds=['lib'],'SOURCE_UNVERIFIED')
  blocked(x=>x.routes[0].evidenceIds=['guess'])
  blocked(x=>delete x.routes[0].signals.SCL)
  blocked(x=>x.routes[0].signals.SDA.pin='8')
  blocked(x=>x.routes.push(structuredClone(x.routes[0])))
  blocked(x=>x.requests[0].evidenceIds=['user'])
})

test('电源、复位、启动、外部时钟和启用的 SWD 不能被抢占',()=>{
  for(const pin of ['1','2','4','5','6','7','14','15']){
    const issues=blocked(x=>x.routes[5].signals.IN.pin=pin)
    assert(issues.some(i=>i.message.includes(pin)))
  }
  blocked(x=>x.fixed.pop())
  blocked(x=>x.fixed[0].net='GND')
  blocked(x=>x.fixed.push({...x.fixed[1]}))
  blocked(x=>x.fixed.push({pin:'16',net:'RESERVED',evidenceIds:['table']}))
  blocked(x=>x.requests[1].signals.TX.net='data')
  blocked(x=>x.requests[0].signals.SCL.net='VCC')
  blocked(x=>x.candidate.pins[19].policy='connect')
  blocked(x=>x.candidate.pins[15].policy='must-open')
})

test('逐向比较输入门限、最大值、开漏上拉及模拟量范围',()=>{
  blocked(x=>x.requests[0].pullup!.maxMv=5000,'ELECTRICAL')
  blocked(x=>x.requests[0].pullup!.minMv=1800,'ELECTRICAL')
  blocked(x=>delete x.requests[0].pullup)
  blocked(x=>x.requests[0].signals.SDA.peer=output)
  blocked(x=>x.requests[1].signals.TX.peer={mode:'in',rx:{...rx,highMv:2800}},'ELECTRICAL')
  blocked(x=>x.requests[1].signals.RX.peer={mode:'out',tx:{...tx,lowMv:900}},'ELECTRICAL')
  blocked(x=>x.requests[2].signals.SWDIO.peer={mode:'bidir',rx,tx:{...tx,maxMv:5000}},'ELECTRICAL')
  blocked(x=>x.requests[3].signals.IN.peer={mode:'analog-out',minMv:100,maxMv:3301},'ELECTRICAL')
  blocked(x=>x.requests[3].signals.IN.peer={mode:'analog-out',minMv:0,maxMv:NaN})
})

test('不拉伸时钟的从机可单向接收 SCL，SDA 仍需开漏双向',()=>{
  const x=sample()
  x.requests[0].signals.SCL.peer=input
  assert(allocatePins(x,index).ok)
  for(const level of [{lowMv:399},{highMv:3201},{maxMv:3399}]){
    const issues=blocked(x=>x.requests[0].signals.SCL.peer={mode:'in',rx:{...rx,...level}},'ELECTRICAL')
    assert.equal(issues[0].path,'/requests/0/signals/SCL')
  }
  blocked(x=>x.requests[0].signals.SCL.peer=output,'ELECTRICAL')
  blocked(x=>x.requests[0].signals.SDA.peer=input,'ELECTRICAL')
  blocked(x=>{x.requests[0].signals.SCL.peer=input;x.requests[0].signals.SDA.peer=input},'ELECTRICAL')
  blocked(x=>{x.requests[0].signals.SCL.peer=input;delete x.requests[0].pullup},'INPUT_INVALID')
})

test('实例、复用组、信号锁定均须同时满足，锁脚需用户或规则依据',()=>{
  blocked(x=>x.requests[0].lock={pins:{SCL:'10'},evidenceIds:['guess']})
  blocked(x=>x.requests[0].lock={pins:{SCL:'10',SDA:'9'},evidenceIds:['user']})
  blocked(x=>x.requests[0].lock={pins:{FAKE:'10'},evidenceIds:['user']})
  blocked(x=>x.requests[0].lock={instance:'I2C2',evidenceIds:['user']})
  blocked(x=>{x.routes[4].mux={SWJ:'ACTIVE'};x.routes[5].mux={SWJ:'DISABLED'}})
  blocked(x=>{x.routes[0].signals.SCL.pin='19';x.requests.push({...x.requests[0],id:'BUS2',
    signals:{SCL:{net:'CLK2',peer:drain},SDA:{net:'DATA2',peer:drain}}})})
  const x=sample()
  x.requests[0].lock={pins:{SCL:'19'},instance:'I2C2',evidenceIds:['user']}
  x.routes.push({...x.routes[0],instance:'I2C2',signals:{SCL:{pin:'19',io:drain},SDA:{pin:'20',io:drain}}})
  x.requests.push({...x.requests[0],lock:undefined,id:'BUS2',signals:{SCL:{net:'CLK2',peer:drain},SDA:{net:'DATA2',peer:drain}}})
  const r=allocatePins(x,index)
  assert(r.ok&&r.value.part.pins['19']==='CLK'&&r.value.part.pins['10']==='CLK2')
})

test('锁脚或重映射约束错写字段不得被静默忽略',()=>{
  blocked(x=>Object.assign(x.requests[0],{pins:{SDA:'20'}}),'INPUT_INVALID')
  blocked(x=>Object.assign(x.requests[0].signals.SDA,{pin:'20'}),'INPUT_INVALID')
  blocked(x=>Object.assign(x.routes[0],{remap:'invalid'}),'INPUT_INVALID')
  blocked(x=>x.requests[0].lock={instance:'I2C1',pins:[],evidenceIds:['user']} as unknown as PinResources['requests'][number]['lock'])
})

test('搜索超限只报告预算不足，不能把部分分配交给编译器',()=>{
  blocked(x=>{
    const adc=x.routes[5],q=x.requests[3]
    x.routes=Array.from({length:6},(_,i)=>({...adc,instance:'CH'+i,signals:{IN:{...adc.signals.IN,pin:String(8+i)}}}))
    x.requests=Array.from({length:7},(_,i)=>({...q,id:'A'+i,signals:{IN:{...q.signals.IN,net:'AIN'+i}}}))
  },'BUDGET_EXHAUSTED')
})

test('整组回溯独立于输入顺序，允许同名电源脚和授权悬空，直接编译原理图',()=>{
  const x=sample(),before=structuredClone(x),r=allocatePins(x,index)
  assert.deepEqual(x,before)
  assert(r.ok)
  x.requests.reverse();x.routes.reverse();x.actual.pins.reverse()
  assert.deepEqual(allocatePins(x,index),r)
  const {candidate,part,assignments}=r.value
  assert.equal(assignments.length,4)
  assert.equal(part.pins['8'],'LOG_TX')
  assert.equal(part.pins['9'],'NC')
  assert.equal(part.pins['10'],'CLK')
  assert.equal(part.pins['11'],'DATA')
  assert.equal(part.pins['1'],part.pins['3'])
  const nets=[...new Set(Object.values(part.pins))].filter(n=>n!=='NC')
  const port={...candidate,id:'K2',query:'接口',pins:nets.map((name,i)=>({number:String(i+1),label:name,role:name,
    policy:'connect' as const,evidenceIds:['table']}))}
  const compiled=compileProposal({parts:[part,{ref:'J2',spec:'K2',pins:Object.fromEntries(nets.map((n,i)=>[String(i+1),n]))}]},
    {candidates:[candidate,port],check:()=>({ok:true,value:assignments,warnings:[]})})
  assert(compiled.ok&&compiled.value.wiring.unused.includes('U7.9'))
})
