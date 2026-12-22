import type {DesignBrief} from '../design-brief.ts'
import {reject,type Gate} from './fact.ts'
import {checkLogicGraph,type LogicGraph,type TruthTable} from './logic-graph.ts'
import {compileMatched,headerRequest} from './netlist.ts'
import type {VerifiedDesign} from './placed.ts'
import {staticRequest,type Selection} from './selection.ts'
import type {SupportMatch} from './support-library.ts'

type Input={brief:DesignBrief,table:TruthTable,graph:LogicGraph,choices:Selection[],support:SupportMatch[]}

export function compileGraph({brief,table,graph,choices,support}:Input):Gate<VerifiedDesign>{
  const request=staticRequest(brief)
  if(!request.ok)return request
  if(brief.locks.length)return reject('NEED_INPUT','/goal/locks','user','组合逻辑不支持整板锁定单一型号')
  const checked=checkLogicGraph(table,choices.map(c=>c.selected.reading.logic),graph)
  if(!checked.ok)return checked
  const headers=headerRequest(brief,table)
  if(!headers.ok)return headers
  if(choices.length!==graph.gates.length||choices.some((c,i)=>c.ref!=='U'+(i+1))||support.length!==choices.length+2)
    return reject('PART_MISMATCH','/parts','research','每门按原顺序分配一个 U 位号和一只旁路电容，另需输入输出排针')
  if(choices.some(c=>c.reasons.supplyV!==request.value.supplyV||c.reasons.model!==c.selected.mpn))
    return reject('PART_MISMATCH','/selection','research','请按当前供电和实际器件重新核实选型')

  // Simulation sorts gates topologically. Physical references belong to the original gate order.
  const gates=graph.gates.map(({inputs:[a,b],output,logic},i)=>{
    const choice=choices[i],signals=new Map([['A',a],['B',b],['Y',output]])
    return {choice,logic,nets:choice.selected.reading.pins.map(p=>(signals.get(p)??p).toUpperCase())}
  })
  const parts=[...gates.map(({choice,logic})=>({ref:choice.ref,query:choice.selected.mpn,purpose:logic+' 逻辑门'})),
    ...support.map(({mpn},i)=>({ref:i<2?'J'+(i+1):'C'+(i-1),query:mpn,
      purpose:i<2?['输入排针','输出排针'][i]:'U'+(i-1)+' 旁路去耦'}))]
  const design={title:'组合逻辑',modules:['逻辑门','接口与去耦']}
  return compileMatched({brief,design,request:request.value,ports:headers.value,parts,support,gates})
}
