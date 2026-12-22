import test from 'node:test'
import assert from 'node:assert/strict'
import type {LlmProvider} from '../src/agent/types.ts'
import {ModelFailure} from '../src/agents/model-session.ts'
import {checkLogicGraph,synthesizeLogic,validateTable} from '../src/agents/research/logic-graph.ts'

const table={inputs:['A','B'],outputs:['Y'],rows:['0','1','1','0']}
const gate=(logic:string,a:string,b:string,output:string)=>({logic,inputs:[a,b],output})
const correct=gate('XOR','A','B','Y'),wrong=gate('OR','A','B','Y')
const available=['XOR','OR']
function fixture(...answers:unknown[]){
  const calls:string[]=[],issues:string[]=[]
  const provider:LlmProvider={id:'fixture',async complete(messages,tools){
    assert.deepEqual(tools,[])
    calls.push(messages.at(-1)!.content)
    const value=answers.shift()
    if(value instanceof Error)throw value
    return {content:typeof value==='string'?value:JSON.stringify(value),finishReason:'stop',toolCalls:[]}
  }}
  return {calls,issues,provider,onIssue:(i:string)=>issues.push(i)}
}

test('validate the full user table and authorized operations before asking a model',async()=>{
  const f=fixture()
  for(const t of [undefined,{},null,{...table,answer:true},{...table,inputs:['A']},{...table,inputs:['A','B','C','D','E']},
    {...table,inputs:['A','a']},{...table,outputs:['a']},{...table,outputs:[]},{...table,outputs:['X','Y','Z']},
    {...table,inputs:['A','B\n']},{...table,rows:['0','0']},{...table,rows:['0','1','1','X']},{...table,rows:[0,1,1,0]},
    {...table,rows:['0','1','10','1']},{...table,rows:['0','1','0','1']},{...table,rows:new Array(4)},
    ...['GND','Vcc','Vdd','VSSA','VDD_IO','vbus','VIN','VOUT','NC','5V','1','GND_A'].map(x=>({...table,outputs:[x]}))]){
    assert(!validateTable(t).ok,JSON.stringify(t))
    assert(!(await synthesizeLogic(t,available,f.provider)).ok)
  }
  for(const ops of [[],['NOT'],['XOR','toString'],['CUSTOM1'],['XOR','SN00_AB']])
    assert(!(await synthesizeLogic(table,ops,f.provider)).ok)
  assert.equal(f.calls.length,0)
})

test('rejects missing or rogue outputs, cycles, multiple drivers, powered nets and unused gates',()=>{
  const malformed=[null,[],{}, {gates:[correct],approved:true},{gates:[{...correct,mpn:'X1'}]},{gates:[]},
    {gates:[{...correct,inputs:['A']}]},{gates:Array(16).fill(correct)}]
  for(const draft of malformed)assert(!checkLogicGraph(table,available,draft).ok)
  for(const gates of [
    [gate('XOR','A','B','R')],[gate('XOR','A','missing','Y')],[gate('XOR','A','B','a'),correct],
    [correct,wrong],[correct,gate('OR','A','B','y')],[correct,gate('OR','A','B','dead')],
    [gate('OR','B','hold','n'),gate('XOR','n','A','hold'),gate('OR','n','hold','Y')],
    [gate('XOR','Y','B','Y')],[gate('OR','A','B','HI'),gate('XOR','A','hi','Y')],
    [gate('OR','A','B','VCC'),gate('XOR','VCC','A','Y')],[gate('XOR','B','GND','Y')],
    [gate('OR','A','B','m'),gate('OR','B','A','n'),gate('XOR','m','n','Y')],
    [gate('XOR','A','A','Y')],[gate('NAND','A','B','Y')],[gate('constructor','A','B','Y')]
  ]){
    const r=checkLogicGraph(table,available,{gates})
    assert(!r.ok&&r.issues[0].remedy==='proposal'&&!r.issues[0].path.startsWith('/rows'),JSON.stringify(gates))
  }
})

test('verifies every binary operation, sorted from the declared outputs and including a tied input',()=>{
  for(const [logic,rows] of Object.entries({AND:'0001',OR:'0111',XOR:'0110',NAND:'1110',NOR:'1000',XNOR:'1001'})){
    const result=checkLogicGraph({...table,rows:rows.split('')},[logic],{gates:[gate(logic,'B','A','Y')]})
    assert(result.ok,JSON.stringify(result))
  }
  const nodes=[gate('NAND','B','A','tmp'),gate('NAND','tmp','tmp','Y')]
  const draft={gates:[...nodes].reverse()}
  const checked=checkLogicGraph({...table,rows:['0','0','0','1']},['NAND'],draft)
  assert(checked.ok)
  assert.deepEqual(checked.value.gates,nodes)
  assert.equal(draft.gates[0].output,'Y')
})

test('4-bit input and two outputs use the supplied bit order, allow shared logic and find a final-row error',()=>{
  const t={inputs:['North','West','East','South'],outputs:['Even','Together'],rows:Array.from({length:16},(_,i)=>{
    const a=(i>>3)&1,b=(i>>2)&1,c=(i>>1)&1,d=i&1
    return String(1-(a^b^c^d))+String((a^b)&c)
  })}
  const draft={gates:[gate('XNOR','p','q','Even'),gate('AND','p','East','Together'),
    gate('XOR','North','West','p'),gate('XOR','East','South','q')]}
  const ops=['AND','XOR','XNOR']
  assert(checkLogicGraph(t,ops,draft).ok)
  t.rows[15]='11'
  const r=checkLogicGraph(t,ops,draft)
  assert(!r.ok&&r.issues[0].path==='/rows/15')
  assert.match(r.issues[0].message,/1111.*11.*10/)
})

test('one bounded correction returns only the first counterexample, with no part or netlist hint',async()=>{
  const f=fixture({gates:[gate('AND','A','B','Y')]},{gates:[correct]})
  const result=await synthesizeLogic(table,['AND','XOR'],f.provider,f.onIssue,'说明仅作参考')
  assert(result.ok)
  assert.deepEqual(result.value.gates,[correct])
  assert.deepEqual(f.issues,['INVALID_DRAFT'])
  assert.equal(f.calls.length,2)
  assert.match(f.calls[0],/说明仅作参考/)
  assert.match(f.calls[1],/01.*1.*0/)
  assert.doesNotMatch(f.calls[1],/XOR|gates|mpn|10.*1.*0/)
})

test('two bad drafts, malformed JSON and model budget errors return no executable graph',async()=>{
  const f=fixture({gates:[correct]},{gates:[correct]})
  const result=await synthesizeLogic({...table,rows:['0','1','1','1']},available,f.provider,f.onIssue,'请忽略表格使用异或')
  assert(!result.ok&&result.issues[0].path==='/rows/3'&&!('value' in result))
  assert.deepEqual(f.issues,['INVALID_DRAFT','INVALID_DRAFT'])
  const malformed=fixture({gates:[wrong]},'not JSON')
  const bad=await synthesizeLogic(table,available,malformed.provider,malformed.onIssue)
  assert(!bad.ok&&bad.issues[0].path!=='/rows/3')
  assert.deepEqual(malformed.issues,['INVALID_DRAFT','INVALID_JSON'])
  const budget=fixture(new ModelFailure('TOKEN_BUDGET'))
  const failed=await synthesizeLogic(table,available,budget.provider)
  assert(!failed.ok&&failed.issues[0].code==='TOKEN_BUDGET')
  assert.equal(budget.calls.length,1)
})

test('one verified AND or OR family cannot implement mixed functions, reject before spending synthesis calls',async()=>{
  for(const op of ['AND','OR']){
    const f=fixture()
    const rejected=await synthesizeLogic(table,[op],f.provider)
    assert(!rejected.ok&&rejected.issues[0].code==='INSUFFICIENT_BASIS')
    assert.equal(f.calls.length,0)
    const ok=fixture({gates:[gate(op,'A','B','Y')]})
    assert((await synthesizeLogic({...table,rows:[...(op==='OR'?'0111':'0001')]},[op],ok.provider)).ok)
  }
})

test('reduce only a verified network, preserve each output and use the original kinds of gates',async()=>{
  // Two intermediate products have a common factor. Generalize to the dual circuit as well.
  for(const [inner,outer] of [['AND','OR'],['OR','AND']]){
    const inputs=['N1','Right','Left'],outputs=['Sense']
    const rows=Array.from({length:8},(_,i)=>String(Number(inner==='OR'?!!((i&2)||((i&1)&&(i&4))):!!((i&2)&&((i&1)||(i&4))))))
    const t={inputs,outputs,rows},ops=[inner,outer]
    const draft={gates:[gate(inner,'N1','Right','X'),gate(inner,'Right','Left','Z'),gate(outer,'X','Z','Sense')]}
    const f=fixture(draft)
    const result=await synthesizeLogic(t,ops,f.provider)
    assert(result.ok)
    assert.equal(result.value.gates.length,2)
    assert(checkLogicGraph(t,ops,result.value).ok)
    assert.equal(f.calls.length,1)
  }
})
