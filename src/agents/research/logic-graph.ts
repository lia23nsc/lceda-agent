import type {LlmProvider} from '../../agent/types.ts'
import {ModelFailure} from '../model-session.ts'
import {askJson,type JsonIssue} from '../open-design.ts'
import {exact,reject,type Gate} from './fact.ts'

/** Binary input order, inputs[0] is the most significant bit. Each row follows outputs in order. */
export type TruthTable={inputs:string[],outputs:string[],rows:string[]}
type Node={logic:string,inputs:[string,string],output:string}
export type LogicGraph={gates:Node[]}
const operations:Record<string,(a:number,b:number)=>number>={
  AND:(a,b)=>a&b,OR:(a,b)=>a|b,XOR:(a,b)=>a^b,
  NAND:(a,b)=>1-(a&b),NOR:(a,b)=>1-(a|b),XNOR:(a,b)=>1-(a^b)
}
const signal=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(v)&&
  !/^(?:NC$|[ADP]?(?:GND|VCC|VDD|VSS)|VBUS|VBAT|VIN$|VOUT$|V\d+(?:V|P)\d+$)/i.test(v)

export function validateTable(raw:unknown):Gate<TruthTable>{
  const bad=(path:string,message:string)=>reject('NEED_INPUT',path,'user',message)
  if(!exact(raw,'inputs,outputs,rows')||!Array.isArray(raw.inputs)||raw.inputs.length<2||raw.inputs.length>4||
    !Array.isArray(raw.outputs)||!raw.outputs.length||raw.outputs.length>2)
    return bad('/table','请提供 2–4 个输入、1–2 个输出及完整真值表')
  const names=[...raw.inputs,...raw.outputs]
  if(!names.every(signal)||new Set(names.map(s=>s.toUpperCase())).size!==names.length)
    return bad('/table','信号须以字母开头，只用字母数字及下划线，不得重名或使用电源、地和 NC')
  const {rows,inputs,outputs}=raw
  if(!Array.isArray(rows)||rows.length!==2**inputs.length||
    ![...rows].every(bits=>typeof bits==='string'&&bits.length===outputs.length&&/^[01]+$/.test(bits)))
    return bad('/rows','按输入二进制升序提供每组输出的 0/1 位串')
  for(const [i,name] of inputs.entries()){
    const mask=1<<(inputs.length-1-i)
    if(rows.every((bits,j)=>bits===rows[j^mask]))return bad('/inputs/'+i,`${name} 不影响任何输出，请核对真值表`)
  }
  return {ok:true,value:{inputs:[...inputs],outputs:[...outputs],rows:[...rows]},warnings:[]}
}

function request(table:unknown,available:readonly string[]):Gate<TruthTable & {available:string[]}>{
  const t=validateTable(table)
  if(!t.ok)return t
  if(!Array.isArray(available)||!available.length||![...available].every(op=>typeof op==='string'&&Object.hasOwn(operations,op)))
    return reject('SOURCE_UNVERIFIED','/available','research','需提供已核验的双输入门功能')
  return {ok:true,value:{...t.value,available:[...new Set<string>(available)]},warnings:[]}
}

function verify({inputs,outputs,rows,available}:TruthTable & {available:string[]},draft:unknown):Gate<LogicGraph>{
  const bad=(path:string,message:string)=>reject('PLAN_INVALID',path,'proposal',message)
  if(!exact(draft,'gates')||!Array.isArray(draft.gates)||!draft.gates.length||draft.gates.length>15)
    return bad('/gates','仅返回 gates，需 1–15 个双输入门')
  const nodes:Node[]=[],drivers=new Set(inputs.map(s=>s.toUpperCase())),used=new Set<string>(),expressions=new Set<string>()
  for(const [i,g] of draft.gates.entries()){
    const path='/gates/'+i
    if(!exact(g,'logic,inputs,output')||typeof g.logic!=='string'||!available.includes(g.logic))
      return bad(path,'每门仅含 logic、inputs、output，logic 只能从 available 选择')
    if(!Array.isArray(g.inputs)||g.inputs.length!==2||!signal(g.inputs[0])||!signal(g.inputs[1])||!signal(g.output))
      return bad(path,'每门需两个输入信号和一个输出信号，不得用电源、地、NC 或常数')
    if(drivers.has(g.output.toUpperCase()))return bad(path+'/output','不得驱动外部输入或重复驱动同名网络')
    const [a,b]=g.inputs,key=[g.logic,...[a,b].sort()].join(':')
    if(expressions.has(key))return bad(path,'重复门节点，请复用已有信号')
    expressions.add(key);drivers.add(g.output.toUpperCase());used.add(a);used.add(b)
    nodes.push({logic:g.logic,inputs:[a,b],output:g.output})
  }
  const ready=new Set(inputs),pending=new Set(nodes),gates:Node[]=[]
  while(pending.size){
    const before=pending.size
    for(const node of pending)if(node.inputs.every(n=>ready.has(n))){
      pending.delete(node);ready.add(node.output);gates.push(node)
    }
    if(pending.size===before)return bad('/gates/'+nodes.findIndex(n=>pending.has(n))+'/inputs','存在循环或输入悬空，请核对信号拼写和驱动来源')
  }
  for(const output of outputs)if(!ready.has(output))return bad('/gates','未驱动指定输出 '+output)
  for(const name of inputs)if(!used.has(name))return bad('/gates','未使用外部输入 '+name)
  // In a DAG, every gate reaches an output iff each sink is an external output.
  for(const [i,g] of nodes.entries())if(!used.has(g.output)&&!outputs.includes(g.output))
    return bad('/gates/'+i+'/output','存在未接到指定输出的多余节点')
  for(const [i,expected] of rows.entries()){
    const bits=i.toString(2).padStart(inputs.length,'0')
    const values=new Map(inputs.map((name,j)=>[name,Number(bits[j])]))
    for(const {logic,inputs:[a,b],output} of gates)values.set(output,operations[logic](values.get(a)!,values.get(b)!))
    const actual=outputs.map(name=>values.get(name)).join('')
    if(actual!==expected)return reject('TRUTH_MISMATCH','/rows/'+i,'proposal',`输入 ${bits} 应输出 ${expected}，实际 ${actual}`)
  }
  return {ok:true,value:{gates},warnings:[]}
}

export function checkLogicGraph(table:unknown,available:readonly string[],draft:unknown):Gate<LogicGraph>{
  const r=request(table,available)
  return r.ok?verify(r.value,draft):r
}

// Factor two branches only if the replacement still passes every row and has no orphaned nodes.
function factor(t:TruthTable & {available:string[]},graph:LogicGraph):LogicGraph{
  const source=new Map(graph.gates.map(g=>[g.output,g]))
  for(const parent of graph.gates){
    const [a,b]=parent.inputs.map(n=>source.get(n))
    if(!a||!b||a===b||a.logic!==b.logic||!['AND:OR','OR:AND'].includes(a.logic+':'+parent.logic))continue
    const common=a.inputs.find(n=>b.inputs.includes(n))
    if(!common)continue
    const other=(g:Node)=>g.inputs[g.inputs[0]===common?1:0]
    const gates=graph.gates.filter(g=>g!==a&&g!==b&&g!==parent)
    gates.push({logic:parent.logic,inputs:[other(a),other(b)],output:a.output},
      {logic:a.logic,inputs:[common,a.output],output:parent.output})
    const checked=verify(t,{gates})
    if(checked.ok)return factor(t,checked.value)
  }
  return graph
}

const prompt='用 available 中的双输入门实现真值表。inputs 首项为最高位，rows 按输入二进制升序，每行按 outputs 顺序。以表为准。'+
  '只返回 {"gates":[{"logic":"门类型","inputs":["信号名","信号名"],"output":"信号名"}]}。'+
  '1–15 门。每门可接同一信号两次。只用外部输入或已有门的输出，内部信号另取英文名。每个目标输出恰好驱动一次。'+
  '不得有重复、闲置、环路、电源、常数、器件型号或解释。'

export async function synthesizeLogic(table:unknown,available:readonly string[],provider:LlmProvider,
  onIssue?:(issue:JsonIssue)=>void,description?:string):Promise<Gate<LogicGraph>>{
  const r=request(table,available)
  if(!r.ok)return r
  // With one output every declared input must affect it. Pure AND/OR networks then have one possible table.
  const {available:ops,outputs,rows}=r.value
  if(outputs.length===1&&ops.length===1&&['AND','OR'].includes(ops[0])&&
    rows.some((bit,i)=>+bit!==Number(ops[0]==='AND'?i===rows.length-1:i>0)))
    return reject('INSUFFICIENT_BASIS','/available','research','已核实的单一门功能不足以实现该真值表，请检查其他候选的资料和读数')
  if(description!==undefined&&(typeof description!=='string'||description.length>500))
    return reject('NEED_INPUT','/description','user','辅助说明请限制在 500 字以内')
  let failure:Gate<never>|undefined
  try{
    return await askJson(provider,prompt,{...r.value,description},draft=>{
      const result=verify(r.value,draft)
      if(result.ok)return {...result,value:factor(r.value,result.value)}
      failure=result
      throw Error(result.issues[0].path+' '+result.issues[0].message)
    },issue=>{
      if(issue!=='INVALID_DRAFT')failure=undefined
      onIssue?.(issue)
    })
  }catch(e){
    if(e instanceof ModelFailure)return reject(e.message,'/gates','operator','模型请求失败，未生成逻辑网络')
    return failure??reject('PLAN_INVALID','/gates','proposal','未得到完整有效的逻辑门清单')
  }
}
