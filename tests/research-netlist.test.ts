import assert from 'node:assert/strict'
import test from 'node:test'
import {designBrief} from '../src/agents/design-brief.ts'
import {compileLogic,headerRequest} from '../src/agents/research/netlist.ts'
import {selectionReasons} from '../src/agents/research/reasons.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'

const goal='单个双输入正逻辑异或门，2.8V 供电，同电源域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 四针输入排针按 B、A、GND、VCC 排列，2.00mm 双针输出排针按 GND、Y 排列。按手册去耦。'
const design={title:'逻辑实验',modules:['逻辑与接口'],questions:[],parts:[
  {ref:'U7',query:'逻辑器件',purpose:'芯片'},{ref:'J5',query:'2P',purpose:'输出'},
  {ref:'J3',query:'4P',purpose:'输入'},{ref:'C6',query:'MLCC',purpose:'去耦'}]}
function part(n:number,names:string[]):LibraryMatch{
  return {manufacturer:'TI',mpn:'FIX'+n,package:n===1?'SOT-23-5':'P'+n,lcsc:'C1000'+n,
    libraryUuid:'lib',symbolUuid:'s'+n,footprintUuid:'f'+n,deviceUuid:'d'+n,pads:names.length,
    pins:names.map((name,i)=>({name,number:String(i+1)})).reverse()}
}
function fixture(){
  const reading={pins:['B','GND','A','VCC','Y'],logic:'XOR',drive:'push-pull',minV:2,maxV:3.3,nf:47}
  const library=part(1,reading.pins),mpn=library.mpn,sha256='a'.repeat(64)
  const selected={mpn,sha256,library,reading,proof:[1,2].map(page=>Array.from({length:10},(_,i)=>({page,line:i+1})))}
  const choice={ref:'U7',selected,reasons:selectionReasons([selected],mpn,2.8,'')}
  const common={source:'library' as const,description:'fixture'}
  const input:SupportMatch={...part(2,['1','2','3','4']),rating:{...common,kind:'header',count:4,pitchMm:2.54,ratedMa:1000,ratedMv:null}}
  const output:SupportMatch={...part(3,['1','2']),rating:{...common,kind:'header',count:2,pitchMm:2,ratedMa:1000,ratedMv:5000}}
  const cap:SupportMatch={...part(4,['1','2']),rating:{...common,kind:'bypass',nf:47,ratedMv:5000,dielectric:'X7R',tolerancePct:10}}
  return {brief:designBrief(goal),design:structuredClone(design),choice,support:[input,output,cap]}
}

test('只采信用户的接口顺序与间距，缺失、重复、矛盾或新增功能均需再确认',()=>{
  for(const g of [goal.replace('四针','3针'),goal.replace('B、A','A、A'),goal.replace('GND、Y','GND、A'),
    goal.replace('2.00mm',''),goal.replace('GND、VCC','VCC、VCC'),goal+'另加指示灯。',goal+'加 USB 接口',
    goal+'排针倒序',goal+'不要去耦',goal.replace('GND、Y','GND、Y、B'),goal.replace('2.54mm','0mm')]){
    assert(!headerRequest(designBrief(g)).ok,g)
  }
})

test('按实际编号连接，改变接插件和芯片脚序时网络一起改变，保留耐压缺项',()=>{
  for(const swap of [false,true]){
    const x=fixture()
    if(swap){
      x.brief=designBrief(goal.replace('B、A','A、B'))
      const {reading,library}=x.choice.selected
      reading.pins=['A','GND','VCC','B','Y']
      library.pins=part(1,reading.pins).pins
    }
    const r=compileLogic(x)
    assert(r.ok)
    const {compiled,library}=r.value
    assert.equal(compiled.wiring.nets.length,5)
    assert.equal(compiled.wiring.unused.length,0)
    const pins=(name:string)=>compiled.wiring.nets.find(n=>n.name===name)?.pins.slice().sort()
    assert.deepEqual(pins('B'),swap?['J3.2','U7.4']:['J3.1','U7.1'])
    assert.deepEqual(pins('VCC'),['C6.1','J3.4',swap?'U7.3':'U7.4'])
    assert.deepEqual(pins('GND'),['C6.2','J3.3','J5.1','U7.2'])
    assert.equal(library.get('J5')?.deviceUuid,'d3')
    assert.equal(r.warnings.length,1)
    assert.match(r.warnings[0].path,/J3/)
  }
})

test('漏件、计划中混入额外功能、错脚和超额定均不得返回连线',()=>{
  const bad:((x:ReturnType<typeof fixture>)=>void)[]=[
    x=>x.design.parts.pop(),x=>x.design.parts.push({ref:'R3',query:'1k',purpose:'修改'}),
    x=>x.design.parts[1].purpose='输入',x=>x.support[0].pins.pop(),x=>x.support[1].pins[0].number='3',
    x=>x.support[0].libraryUuid='project',x=>x.support.reverse(),x=>x.choice.selected.library.pins.reverse().pop(),
    x=>x.choice.selected.reading.pins.reverse(),x=>x.choice.selected.reading.minV=3,
    x=>x.choice.selected.reading.logic='NAND',x=>x.choice.selected.reading.nf=10,
    x=>x.support[0].rating.ratedMv=2500,x=>x.support[2].rating.ratedMv=2000,
    x=>x.brief=designBrief(goal+'禁用 C10004'),x=>x.choice.selected.library.mpn='ALT',
    x=>x.support[2].deviceUuid=x.support[1].deviceUuid,x=>x.support.pop()
  ]
  for(const mutate of bad){const x=fixture();mutate(x);assert(!compileLogic(x).ok,String(mutate))}
})
