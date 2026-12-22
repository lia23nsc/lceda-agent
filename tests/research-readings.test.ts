import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import type {LlmProvider} from '../src/agent/types.ts'
import {ModelFailure} from '../src/agents/model-session.ts'
import {readEvidence} from '../src/agents/research/readings.ts'
import type {OfficialSource} from '../src/agents/research/sources.ts'

const pdf=Buffer.from('%PDF-1.7\nfixture\n%%EOF')
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
const source:OfficialSource={identity:{manufacturer:'Demo',mpn:'DEMOABC',package:'SOT-23-5'},family:'DEMO',
  sourceUrl:'private-url',finalUrl:'private-url',fetchedAt:'',cached:true,pdf,sha256:hash(pdf),
  order:{productPage:'private-url',locator:'private-locator',pkg:'SOT-23 (ABC)',code:'ABC',count:5,sha256:'a'.repeat(64)}}
const reading={pins:['A','GND','B','Y','VCC'],minV:2.2,maxV:4.8,nf:47,logic:'NAND',drive:'push-pull'}
const text=['DEMO','ABC package','Pin Functions',...reading.pins.map((p,i)=>`${i+1} ${p} signal`),
  'Positive-NAND Gate','VOH High-level output voltage','VOL Low-level output voltage',
  'Recommended Operating Conditions','Supply voltage 2.2 4.8 V','47 nF bypass capacitor'].join('\n')
const pages=()=>[{page:1,text}]
function model(...answers:unknown[]){
  const calls:string[]=[]
  const provider:LlmProvider={id:'fixture',async complete(messages,tools){
    assert.deepEqual(tools,[])
    calls.push(JSON.stringify(messages))
    const reply=answers.shift()
    if(reply instanceof Error)throw reply
    return {content:JSON.stringify(reply??reading),toolCalls:[],finishReason:'stop'}
  }}
  return {provider,calls}
}

test('手册被替换、PDF 不完整或订货行不能确定脚数及封装码时不发起读数',async()=>{
  const {provider,calls}=model(),bad=Buffer.from('%PDF-1.7')
  let parsed=0
  for(const src of [{...source,sha256:'a'.repeat(64)},{...source,pdf:bad,sha256:hash(bad)},
    ...[{count:null},{count:6},{code:null},{code:'XYZ'}].map(x=>({...source,order:{...source.order,...x}}))]){
    const result=await readEvidence(src,provider,undefined,()=>{parsed++;return pages()})
    assert.equal(result.ok,false)
  }
  assert.equal(parsed,0)
  assert.equal(calls.length,0)
})

test('两种提取都要完整、受限且命中确切的系列，失败不发送内容或回显异常',async()=>{
  const {provider,calls}=model()
  for(const layout of [[],[{page:2,text}],[{page:1,text:'X'+text}],[{page:1,text:text.replace('DEMO','DEMO-R')}],
    [...pages(),{page:2,text:''}],[{page:1,text:text+'x'.repeat(2_000_000)}],
    [{page:1,text:text+'x'.repeat(50000)}],null]){
    const result=await readEvidence(source,provider,undefined,(_,format)=>{
      if(format==='plain')return pages()
      if(!layout)throw Error('private-stderr')
      return layout
    })
    assert.equal(result.ok,false)
    assert.doesNotMatch(JSON.stringify(result),/private|Positive-NAND/)
  }
  assert.equal(calls.length,0)
})

test('独立读数即使均有原文支持，二者冲突时也不能取其一',async()=>{
  const {provider,calls}=model(reading,{...reading,nf:22})
  const result=await readEvidence(source,provider,undefined,(_,format)=>
    format==='plain'?pages():[{page:1,text:text.replace('47 nF','22 nF')}])
  assert.equal(calls.length,2)
  assert.ok(!result.ok&&result.issues[0].code==='READING_CONFLICT')
})

test('相同的模型答案也要分别核对全文，错误脚号、封装或缺少推荐值均阻塞',async()=>{
  for(const wrong of [text.replace('3 B','2 B'),text.replace('ABC package','XYZ package'),
    text.replace('Recommended Operating Conditions','Absolute Maximum Ratings'),text+'\nOpen drain output']){
    const {provider,calls}=model()
    const result=await readEvidence(source,provider,undefined,(_,format)=>format==='plain'?pages():[{page:1,text:wrong}])
    assert.equal(result.ok,false)
    assert.equal(calls.length,3)
    assert.doesNotMatch(JSON.stringify(result),/Positive-NAND|signal/)
  }
})

test('每种读数独立纠正一次，输出仅含读数和从 1 开始的两组原文坐标',async()=>{
  const {provider,calls}=model({...reading,unexpected:'first-reply'},reading,{...reading,pins:reading.pins.slice(1)},reading)
  const issues:string[]=[],formats:string[]=[]
  const result=await readEvidence(source,provider,i=>issues.push(i),(bytes,format)=>{
    assert.deepEqual(bytes,pdf)
    formats.push(format)
    return [{page:1,text:format==='plain'?text:'\n'+text}]
  })
  assert.deepEqual(formats,['plain','layout'])
  assert.deepEqual(issues,['INVALID_DRAFT','INVALID_DRAFT'])
  assert.equal(calls.length,4)
  assert.doesNotMatch(calls.join(''),/private/)
  assert.doesNotMatch(calls[2],/first-reply|assistant/)
  const lines=[4,5,6,7,8,13,14,9,10,11]
  assert.deepEqual(result,{ok:true,warnings:[],value:{reading,proof:[0,1].map(delta=>lines.map(line=>({page:1,line:line+delta})))}})
})

test('提供方失败独立于读数错误，不能泄出模型、PDF 或进程异常内容',async()=>{
  for(const error of [new ModelFailure('CALL_BUDGET'),new ModelFailure('HTTP_429'),new ModelFailure('private-model'),Error('private-model')]){
    const {provider,calls}=model(error)
    const result=await readEvidence(source,provider,undefined,pages)
    assert.ok(!result.ok)
    if(!error.message.includes('private'))assert.equal(result.issues[0].code,error.message)
    assert.doesNotMatch(JSON.stringify(result),/private|Positive-NAND/)
    assert.equal(calls.length,1)
  }
})

test('纠正指出有问题的字段和单位，不向模型透出原文或预填值',async()=>{
  const {provider,calls}=model({...reading,nf:null},reading,{...reading,drive:'CMOS'},reading)
  const result=await readEvidence(source,provider,undefined,pages)
  assert.ok(result.ok)
  const corrections=[calls[1],calls[3]].map(c=>JSON.parse(c).at(-1).content)
  assert.match(corrections[0],/nf.*nF/)
  assert.match(corrections[1],/drive/)
  assert.doesNotMatch(corrections.join(''),/47|NAND|push-pull|signal/)
})

test('针序与目标封装不符时，纠正提示要求按物理编号重排且不给出正确标签',async()=>{
  const {provider,calls}=model({...reading,pins:[...reading.pins].reverse()},reading,reading)
  const result=await readEvidence(source,provider,undefined,pages)
  assert.ok(result.ok)
  const detail=JSON.parse(calls[1]).at(-1).content
  assert.match(detail,/pins.*封装.*脚号/)
  assert.doesNotMatch(detail,/GND|VCC|conflicting pin/)
})

test('模型摘录跳过通用测试图和绝对额定值，原文出现器件开漏声明仍阻塞',async()=>{
  const extract=()=>[...pages(),{page:2,text:['Absolute Maximum Ratings','Supply voltage 0 8 V',
    '6 Parameter Measurement Information','Open Drain','3-STATE AND OPEN-DRAIN OUTPUTS'].join('\n')}]
  const {provider,calls}=model()
  const ok=await readEvidence(source,provider,undefined,extract)
  assert(ok.ok)
  for(const call of calls){
    const {rows}=JSON.parse(JSON.parse(call)[1].content)
    assert.doesNotMatch(rows.join('\n'),/open.drain|0 8 V/i)
    assert.match(rows.join('\n'),/VOH.*\n.*VOL/)
  }
  const invalid=await readEvidence(source,provider,undefined,()=>[...extract(),{page:3,text:'Device uses open-drain outputs'}])
  assert(!invalid.ok&&invalid.issues[0].code==='READING_UNVERIFIED')
})

test('低推理模型混入脚号、相邻空脚、逻辑修饰或测试图驱动时纠正具体字段，不提示答案',async()=>{
  for(const [bad,expected] of [
    [{pins:['A 1','GND 2','B 3','NC 5','VCC 5','Y 4']},/pins.*脚名/],
    [{logic:'POS-NAND'},/logic.*修饰/],
    [{drive:'open-drain'},/drive.*VOH.*VOL/]
  ] as const){
    const {provider,calls}=model({...reading,...bad},reading,reading)
    const r=await readEvidence(source,provider,undefined,pages)
    assert(r.ok&&calls.length===3)
    const detail=JSON.parse(calls[1]).at(-1).content
    assert.match(detail,expected)
    assert.doesNotMatch(detail,/GND|VCC|NAND|push-pull|open-drain|47/)
    assert.doesNotMatch(JSON.parse(calls[0])[0].content,/NAND|push-pull|open-drain/)
  }
})

test('显式脚号映射可无损转换，缺号、越界、前导零及错号均拒绝',async()=>{
  const pins=Object.fromEntries(reading.pins.map((name,i)=>[i+1,name]))
  const {provider,calls}=model({...reading,pins},reading)
  const good=await readEvidence(source,provider,undefined,pages)
  assert(good.ok&&Array.isArray(good.value.reading.pins)&&calls.length===2)
  for(const invalid of [{...pins,6:'NC'},{...pins,'01':'A'},{...pins,1:'Y',4:'A'},{...pins,3:undefined}]){
    const wrong={...reading,pins:invalid}
    assert(!(await readEvidence(source,model(wrong,wrong).provider,undefined,pages)).ok)
  }
})
