import assert from 'node:assert/strict'
import test from 'node:test'
import {designBrief} from '../src/agents/design-brief.ts'
import {headerRequest} from '../src/agents/research/netlist.ts'
import type {LogicGraph,TruthTable} from '../src/agents/research/logic-graph.ts'
import {compileGraph} from '../src/agents/research/logic-compile.ts'
import {lockDesign} from '../src/agents/research/placed.ts'
import {selectionReasons} from '../src/agents/research/reasons.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'
import type {Selection} from '../src/agents/research/selection.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'

const goal='组合逻辑，2.8V 供电，同电源域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 五针输入排针按 EN、GND、A1、D_IN、VCC 排列，2mm 三针输出排针按 N_HOLD、GND、PASS 排列。按原厂手册去耦。'
const table:TruthTable={inputs:['A1','D_IN','EN'],outputs:['PASS','N_HOLD'],rows:['11','11','10','00','10','00','11','11']}

test('排针按用户指定脚序，真值表只限定信号集合，支持中文和数字针数',()=>{
  for(const text of [goal,goal.replace('五针','5P').replace('三针','3针')]){
    const r=headerRequest(designBrief(text),table)
    assert(r.ok)
    assert.deepEqual(r.value.map(p=>p.nets),[['EN','GND','A1','D_IN','VCC'],['N_HOLD','GND','PASS']])
  }
  const four={inputs:['A','B','C','D'],outputs:['OUT'],rows:Array.from('0110100110010110')}
  const text=goal.replace('五针','六针').replace('EN、GND、A1、D_IN','C、D、GND、A、B')
    .replace('三针','两针').replace('N_HOLD、GND、PASS','OUT、GND')
  assert(headerRequest(designBrief(text),four).ok)
})

test('漏信号、错向、混入内部节点、重复脚、额外功能或缺手册去耦均拦截',()=>{
  for(const text of [goal.replace('三针','2针'),goal.replace('D_IN','N_HOLD'),goal.replace('A1','MID'),
    goal.replace('PASS','N_HOLD'),goal.replace('三针输出','三针输入'),goal.replace('按原厂手册去耦',''),
    goal+'另加指示灯',goal+'排针倒序',goal+'不要去耦',goal+'改用 22nF'])assert(!headerRequest(designBrief(text),table).ok,text)
  assert(!headerRequest(designBrief(goal)).ok)
  assert(!headerRequest(designBrief(goal.replace('PASS','N_HOLD')),{...table,outputs:['N_HOLD','N_HOLD']}).ok)
})

function device(id:number,labels:string[]):LibraryMatch{
  return {manufacturer:'TEST',mpn:'PART'+id,lcsc:'C2000'+id,package:id<3?'SOT-23-5':'PKG'+id,
    libraryUuid:'lib',deviceUuid:'d'+id,footprintUuid:'f'+id,symbolUuid:'s'+id,pads:labels.length,
    pins:labels.map((name,i)=>({name,number:String(i+1)})).reverse()}
}
function choice(ref:string,xor=false):Selection{
  const pins=xor?['Y','B','A','GND','VCC']:['B','GND','A','VCC','Y']
  const reading={pins,logic:xor?'XOR':'NAND',drive:'push-pull',minV:2,maxV:3.3,nf:xor?47:100}
  const library=device(xor?2:1,pins),mpn=library.mpn
  const selected={reading,library,mpn,sha256:(xor?'a':'b').repeat(64),proof:[[{page:1,line:1}],[{page:2,line:3}]]}
  return {ref,selected,reasons:selectionReasons([selected],mpn,2.8,'')}
}
function fixture(){
  // Deliberately out of topological order. The first gate takes the same signal twice.
  const graph:LogicGraph={gates:[{logic:'NAND',inputs:['mid','mid'],output:'N_HOLD'},
    {logic:'XOR',inputs:['A1','D_IN'],output:'mid'},{logic:'NAND',inputs:['mid','EN'],output:'PASS'}]}
  const common={source:'library' as const,description:'fixture',ratedMv:5000}
  const cap=(nf:number):SupportMatch=>({...device(nf,['1','2']),rating:{...common,kind:'bypass',nf,dielectric:'X7R',tolerancePct:10}})
  const support:SupportMatch[]=[
    {...device(3,['1','2','3','4','5']),rating:{...common,kind:'header',pitchMm:2.54,count:5,ratedMa:500,ratedMv:null}},
    {...device(4,['1','2','3']),rating:{...common,kind:'header',pitchMm:2,count:3,ratedMa:500}},cap(100),cap(47),cap(100)]
  return {brief:designBrief(goal),table:structuredClone(table),graph,choices:[choice('U1'),choice('U2',true),choice('U3')],support}
}

test('按原门序逐脚编译，共用同款芯片和旁路件，接入绘制前的身份锁定',()=>{
  const x=fixture()
  x.choices[2].selected.library.pins.reverse()
  x.support[4].pins.reverse()
  const r=compileGraph(x)
  assert(r.ok)
  const {compiled,library}=lockDesign(r.value)
  const nets=Object.fromEntries(compiled.wiring.nets.map(n=>[n.name,n.pins.slice().sort()]))
  assert.deepEqual(nets,{
    EN:['J1.1','U3.1'],A1:['J1.3','U2.3'],D_IN:['J1.4','U2.2'],MID:['U1.1','U1.3','U2.1','U3.3'],
    N_HOLD:['J2.1','U1.5'],PASS:['J2.3','U3.5'],VCC:['C1.1','C2.1','C3.1','J1.5','U1.4','U2.5','U3.4'],
    GND:['C1.2','C2.2','C3.2','J1.2','J2.2','U1.2','U2.4','U3.2']})
  assert.deepEqual(compiled.wiring.unused,[])
  assert.deepEqual(compiled.rules,['C1','C2','C3'])
  assert.equal(library.size,8)
  assert.equal(compiled.mapping.get('U2')?.source,x.choices[1].selected.sha256)
  assert.deepEqual(r.warnings.map(w=>w.path),['/parts/J1'])
})

type Mutation=(x:ReturnType<typeof fixture>)=>void
function rejects(mutations:Mutation[]){
  for(const mutate of mutations){const x=fixture();mutate(x);assert(!compileGraph(x).ok,String(mutate))}
}

test('真值偏差、环路、次序错配、锁料、禁料和不同域条件必须在绘制前拒绝',()=>{
  rejects([x=>x.table.rows[0]='00',x=>x.graph.gates[1].inputs[0]='PASS',x=>x.choices.pop(),
    x=>x.choices[1].ref='U4',x=>x.choices[1].selected.reading.logic='NAND',x=>x.choices[1].selected.reading.drive='open-drain',
    x=>x.brief=designBrief(goal+'指定 PART1'),x=>x.brief=designBrief(goal+'禁用 C20002'),x=>x.brief=designBrief(goal+'禁用 C200047'),
    x=>x.brief=designBrief(goal.replace('同电源域','跨电源域')),x=>x.brief=designBrief(goal.replace('静态','高速')),
    x=>x.choices[1].selected.reading.minV=3,x=>x.choices[1].selected.library.package='SOT-23-6',
    x=>x.choices[1].selected.sha256='missing',x=>x.choices[1].selected.library.pins[1].name='A'])
})

test('即使仍在额定范围内，更改电源后也须用新条件重新核实选型',()=>{
  rejects([x=>x.brief=designBrief(goal.replace('2.8V','3V')),x=>x.choices[1].reasons.model='PART1',
    x=>x.choices[1].selected.reading.pins[0]='constructor'])
})

test('辅助件错序、额定不足、去耦不足或重复库件记录冲突均拦截',()=>{
  rejects([x=>x.support.pop(),x=>x.support.push(x.support[2]),x=>x.support.unshift(x.support.pop()!),
    x=>x.support.splice(2,2,x.support[3],x.support[2]),x=>x.support[1].rating.ratedMv=2000,
    x=>x.support[3].rating.ratedMv=2500,x=>x.support[1].pins[0].number='2',x=>x.support[0].libraryUuid='project',
    x=>x.support[4].deviceUuid='other',x=>x.support[4].lcsc='C1000',x=>x.support[4].rating.ratedMv=4500,
    x=>x.choices[2].selected.library.symbolUuid='other',x=>x.choices[2].selected.sha256='c'.repeat(64),
    x=>x.choices[2].selected.reading.maxV=4,x=>x.choices[2].selected.library.pins[0].name='GND'])
})
