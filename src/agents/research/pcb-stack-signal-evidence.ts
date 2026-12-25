import {isDeepStrictEqual as same} from 'node:util'
import {exact,reject,type Gate} from './fact.ts'
import {planSignalGroups,verifySignalGroups,type SignalGroupInput,type SignalGroups} from './pcb-signal-groups.ts'
import {stackPlaneTopology} from './pcb-stack-power.ts'
import {verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import type {StackPlan} from './pcb-stack.ts'

export type StackSignalEvidence={target:StackSeed['target'],stack:StackPlan,
  context:Omit<SignalGroupInput,'design'>,report:SignalGroups}
const mismatch=()=>reject('STACK_SIGNAL_BINDING','/pcb/stack/signals','research','核对重开网表、信号分组及叠层的实际地网、供电网')

function matches(plan:StackPlan,report:SignalGroups,supplyNets:string[]){
  const {ground,supplies}=stackPlaneTopology(plan)
  return report.ground===ground&&same(report.supplyNets,supplyNets)&&(!supplies.length||same(supplies,supplyNets))
}

/** The input must come from the reviewed system planner, before any writes. */
export function prepareStackSignals(seed:StackSeed,input:SignalGroupInput):Gate<{plan:StackPlan,evidence:StackSignalEvidence}>{
  const stack=verifyStackSeed(seed);if(!stack.ok)return stack
  const groups=planSignalGroups(input);if(!groups.ok)return groups
  const {request,allocation,evidence,power:{budget}}=input,report=groups.value,{plan}=stack.value
  try{
    if(!matches(plan,report,report.supplyNets))return mismatch()
    const {mode,ports,supply,pullupOhm,bootOhm}=request
    const context={request:{mode:{i2c:mode.i2c,swd:mode.swd,boot:mode.boot},ports,supply,pullupOhm,bootOhm},allocation,evidence,power:{budget}}
    return {ok:true,value:{plan,evidence:structuredClone({target:seed.target,stack:plan,context,report})},warnings:groups.warnings}
  }catch{return mismatch()}
}

/** Cross-check the saved report against the actual independently reopened design. */
export function verifyStackSignalEvidence(seed:StackSeed,design:SignalGroupInput['design'],saved:StackSignalEvidence,
  supplyNets:string[]):Gate<SignalGroups>{
  try{
    const checked=verifyStackSeed(seed);if(!checked.ok)return mismatch()
    if(!exact(saved,'target,stack,context,report')||!same(saved.target,seed.target)||!same(saved.stack,checked.value.plan)||
      !exact(saved.context,'request,allocation,evidence,power')||!matches(checked.value.plan,saved.report,supplyNets))return mismatch()
    return verifySignalGroups({...saved.context,design},saved.report)
  }catch{return mismatch()}
}
