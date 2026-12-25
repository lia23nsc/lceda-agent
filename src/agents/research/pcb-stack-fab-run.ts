import assert from 'node:assert/strict'
import {isDeepStrictEqual} from 'node:util'
import {reject,type Gate} from './fact.ts'
import {exportBundle,finishFabrication,readFabArchive,readFabEvidence,verifyBundle,writeFabEvidence,
  type FabIO,type Fabrication,type FabReview} from './pcb-fabrication.ts'
import {measureFootprints} from './pcb-masks.ts'
import {comparePour} from './pcb-pour-run.ts'
import {verifyStackReadings,type StackReading} from './pcb-stack-evidence.ts'
import {verifyStackGerber} from './pcb-stack-fabrication.ts'
import type {StackReturnReport} from './pcb-stack-return.ts'
import {readStackRoutedPcb,verifyStackRoutedBoard,type StackRoutedBoard} from './pcb-stack-route-run.ts'
import type {PcbTarget} from './pcb-transfer.ts'

export type StackFabrication=Fabrication & {reopened:StackReading,reopenedSha256:string,stackSha256:string,report:StackReturnReport}
const receipt='stack-route-reopened.json'
const fail=()=>reject('FABRICATION_UNVERIFIED','/stack/fab','operator','需同一多层板副本的保存、独立重开、实填与制造证据')

function review(target:PcbTarget,board:StackRoutedBoard,reopened:StackReading,reopenedSha256:string):FabReview<StackFabrication>{
  return (bytes,dir,masks)=>{
    const seed=target.stack!,{plan,input,reading}=board
    const actual=readFabEvidence(dir,receipt,reopenedSha256) as StackRoutedBoard
    if(!isDeepStrictEqual(actual.signalEvidence,board.signalEvidence))
      return reject('STACK_SIGNAL_BINDING','/stack/fab/signals','research','重开工程的信号分组证据与保存时不一致')
    const proof=verifyStackRoutedBoard(target,actual);if(!proof.ok)return proof
    const {observed}=actual
    assert.deepEqual(actual.reading,reopened)
    assert.deepEqual(actual.input,input);assert.deepEqual(actual.placed,board.placed)
    assert.deepEqual(actual.ids,board.ids);assert.deepEqual(actual.report,board.report)
    comparePour(observed,board.observed)
    const stack=verifyStackReadings(seed.input,seed.target,reading,reopened)
    if(!stack.ok)return stack
    assert.deepEqual(stack.value.plan,plan)
    const {evidence,titles}=measureFootprints(input.placement.snapshot.parts,masks)
    const checked=verifyStackGerber(readFabArchive(bytes.gerber),plan,input,observed,evidence)
    if(!checked.ok)return checked
    const {parts,report,layers,drills,chords}=checked.value
    const done=finishFabrication(target,board,bytes,dir,masks,titles,parts,{layers,drills,chords,lines:observed.lines.length,
      vias:observed.vias.length+observed.stitches.length,stitches:observed.stitches.length})
    if(!done.ok)return done
    return {ok:true,value:{...done.value,reopened,reopenedSha256,stackSha256:stack.value.receiptSha256,report},warnings:checked.warnings}
  }
}

/** The owner closes the routing session before opening this one. No PCB mutations or retries. */
export async function exportStackFabrication(original:PcbTarget,saved:StackRoutedBoard,dir:string,
  {sessionId,...io}:FabIO<StackRoutedBoard> & {sessionId:string}):Promise<Gate<StackFabrication>>{
  try{
    const {target,board}=structuredClone({target:original,board:saved})
    const checked=verifyStackRoutedBoard(target,board);if(!checked.ok)return checked
    const seed=target.stack!
    assert(typeof sessionId==='string'&&sessionId&&sessionId.trim()===sessionId&&
      ![seed.saved.sessionId,seed.reopened.sessionId,board.reading.sessionId].includes(sessionId))
    const recheck=()=>readStackRoutedPcb(target,board,{read:io.read,sessionId})
    let digest=''
    const onReopened=async (actual:StackRoutedBoard)=>{
      digest=writeFabEvidence(dir,receipt,actual)
      await io.onReopened?.(actual)
    }
    return exportBundle(target,board,dir,{...io,onReopened},recheck,current=>review(target,board,current.reading,digest))
  }catch{return fail()}
}

/** Reconstruct the routing proof from the raw saved observations before checking files and the second physical read. */
export async function verifyStackFabrication(original:PcbTarget,saved:StackRoutedBoard,dir:string,
  expected:StackFabrication):Promise<Gate<StackFabrication>>{
  try{
    const {target,board,proof}=structuredClone({target:original,board:saved,proof:expected})
    const checked=verifyStackRoutedBoard(target,board);if(!checked.ok)return checked
    return verifyBundle(dir,proof,review(target,board,proof.reopened,proof.reopenedSha256))
  }catch{return fail()}
}
