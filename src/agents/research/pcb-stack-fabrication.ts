import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {compareArtwork,type MaskEvidence} from './pcb-fabrication-copper.ts'
import {verifyStackReturn,type StackReturnObservation,type StackReturnReport} from './pcb-stack-return.ts'
import type {StackRouteInput} from './pcb-stack-route-plan.ts'
import type {StackPlan} from './pcb-stack.ts'
import type {PcbPart} from './pcb-transfer.ts'

type StackGerber={parts:PcbPart[],layers:number[],drills:number,chords:number,report:StackReturnReport}

/** The host binds the saved and reopened stack, PCB identity, 10 mil outline,
 * DRC and footprint sources. Check each positive copper layer against that readback. */
export function verifyStackGerber(files:Map<string,string>,plan:StackPlan,input:StackRouteInput & {maxDetourMil?:number},
  observed:StackReturnObservation,masks:MaskEvidence[]):Gate<StackGerber>{
  const checked=verifyStackReturn(plan,input,observed)
  if(!checked.ok)return checked
  try{
    const layers=plan.copper.map(c=>c.layerId),vias=[...observed.vias,...observed.stitches]
    assert(Array.isArray(masks))
    const {parts,observation,chords}=compareArtwork(files,{parts:input.placement.snapshot.parts,board:input.board,
      width:10,order:layers,lines:observed.lines,vias},observed,masks)
    const actual=chords?verifyStackReturn(plan,input,observation):checked
    if(!actual.ok)return actual
    assert.deepEqual(actual.value.planes,checked.value.planes)
    assert.deepEqual(actual.value.powerPlanes,checked.value.powerPlanes)
    const power=actual.value.powerPlanes??[]
    assert.deepEqual(power.map(p=>[p.layer,p.net]),plan.copper.filter(c=>c.role==='power').map(c=>[c.layerId,c.net]))
    if(layers.length>4)assert(power.length===2&&input.supplyNets.length===1&&
      power.every(p=>p.net===input.supplyNets[0]&&p.solids>0&&p.supplyIds.length>0))
    const drills=vias.length+parts.flatMap(p=>p.pads).filter(p=>p.plated).length
    return {ok:true,value:{parts,layers,drills,chords,report:actual.value},warnings:checked.warnings}
  }catch{return reject('STACK_GERBER_UNVERIFIED','/stack/gerber','operator','逐层复核铜层顺序、实填轮廓、地和电源连接、孔环、钻孔、焊盘开口和板框')}
}
