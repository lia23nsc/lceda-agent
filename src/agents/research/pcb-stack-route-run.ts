import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {checkSingleEnded,pairFailure,readSingleEnded} from './pcb-differential.ts'
import {verifyPlacedBoard,type PlacedBoard} from './pcb-place-run.ts'
import {verifyPadConnections} from './pcb-pour.ts'
import {comparePour,pourChecks,pourMeasure} from './pcb-pour-run.ts'
import {routeCoordinate} from './pcb-route-check.ts'
import {bindLines,ownedIds} from './pcb-route-run.ts'
import {bindStackCopper,inspectStackPour,planeIntent,planeNets,routeRequest,verifyStackRoutedBoard,
  routeFailure,type PourIds,type RouteIds,type StackData,type StackRoutedBoard,type StackRouteOptions} from './pcb-stack-route-evidence.ts'
import {planStackRoutes} from './pcb-stack-route-plan.ts'
import {normalizeStackPour,verifyStackReturn} from './pcb-stack-return.ts'
import {checkStackReading} from './pcb-stack-seed.ts'
import type {PhysicalReading} from './pcb-stack-source.ts'
import {pcbScope,pcbSource,type PcbTarget} from './pcb-transfer.ts'

export {verifyStackRoutedBoard,type StackRoutedBoard,type StackRouteOptions}
type Reader={read:(code:string)=>Promise<unknown>,sessionId:string}
type Writer=Reader & {record:(name:string,data:unknown)=>void}
type Sample={data:StackData,physical:PhysicalReading}
export type RoutedSample=Sample & {ids:RouteIds}
type RetainedCopper={snapshot:Pick<StackRoutedBoard,'reading'> & {data:StackData},ids:RouteIds & PourIds,
  report:StackRoutedBoard['report'],classification?:'RETAINED'|'POUR_ONLY'}
type Checks=Pick<StackRoutedBoard,'drc'|'complete'|'ratlines'>
const passed={drc:true,ratlines:0,complete:true} as const

const scope=(target:PcbTarget,plan:StackRoutedBoard['plan'])=>pcbScope(target,'stack')+pourMeasure(planeNets(plan))
const unchanged=(data:StackData)=>`
  if(JSON.stringify(await snapshot())!==${JSON.stringify(JSON.stringify(data))})throw Error('changed');
  await check();`
const identities=(owned:string[])=>`
  const seen=new Set(${JSON.stringify(owned)});
  const add=(ids,p)=>{const k=id(p);if(!k.trim()||seen.has(k))throw Error('identity');seen.add(k);ids.push(k);};`
const failed=(path:string)=>reject('STACK_ROUTE_UNVERIFIED',path,'operator','核对原多层副本、线孔、铺铜、详细 DRC 和飞线，写入不明禁止重放')

/** Only a fresh empty layout may create tracks. On recovery the owner supplies the
 * verified prior sample and the live board must still match it before any pour. */
export async function routeStackPcb(original:PcbTarget,previous:PlacedBoard,policy:StackRouteOptions,
  {read,sessionId,record}:Writer,recovery?:RoutedSample,prior?:RetainedCopper):Promise<Gate<StackRoutedBoard>>{
  let stage='/stack/route/before'
  try{
    const {target,placed,options,resume,retained}=structuredClone({target:original,placed:previous,options:policy,resume:recovery,retained:prior})
    const signals=checkSingleEnded(target.input.design.compiled);if(!signals.ok)return signals
    const {plan,input}=routeRequest(target,placed,options),seed=target.stack!
    const source=await pcbSource(target,read);if(!source.ok)return source
    const code=scope(target,plan),invoke=(js:string)=>readSingleEnded(read,code+js)
    const checkSource=async()=>assert.deepEqual(await pcbSource(target,read),source)
    const log=(name:string,data:unknown)=>record(name,structuredClone(data))
    const before=await invoke('return {data:await snapshot(),physical};') as Sample
    const reading=checkStackReading(seed,sessionId,before.physical),{board,observation}=before.data
    assert.deepEqual(verifyPlacedBoard(target,placed.request,source.value,board),placed)
    const hasFill=!!(observation.pours.length||observation.regions.length||observation.poured.length)
    if(retained?.classification&&retained.classification!==(hasFill?'RETAINED':'POUR_ONLY'))
      return reject('REPLAY_MISMATCH','/stack/retention/pours','operator','现场铺铜状态与只读检查不一致，禁止切换恢复动作')
    // An independent reopen with the complete, original fill needs no document write.
    if(resume&&retained&&hasFill){
      stage='/stack/route/retained'
      const {ids,snapshot,report}=retained
      assert.notEqual(sessionId,snapshot.reading.sessionId)
      assert.deepEqual(reading,{...snapshot.reading,sessionId})
      assert.deepEqual(snapshot.data.copper,resume.data.copper)
      assert.deepEqual(before.data,snapshot.data)
      const candidate=planStackRoutes(plan,input);if(!candidate.ok)return candidate
      const observed=inspectStackPour(plan,input,placed,candidate.value,before.data,ids)
      const checks=await invoke(pourChecks+unchanged(before.data)+'return {drc,complete,ratlines};') as Checks
      assert.deepEqual(checks,passed)
      const verified=await readStackRoutedPcb(target,{plan,input,placed,reading,raw:before.data,ids,observed,report,...checks,
        ...(options.signalEvidence?{signalEvidence:options.signalEvidence}:{})},{read,sessionId})
      if(verified.ok)await log('stack-route-verified',verified.value)
      return verified
    }
    if(resume)assert.deepEqual(before.data,resume.data)
    else assert.deepEqual(before.data.copper,{lines:[],vias:[]})
    assert.deepEqual(observation,{pours:[],regions:[],poured:[],heat:observation.heat})
    verifyPadConnections({placed},planeNets(plan),observation.heat)
    const result=planStackRoutes(plan,input);if(!result.ok)return result
    const expected=result.value,{route:{lines,vias},stitches}=expected,intent=planeIntent(plan,input)
    const same=(sample:Sample)=>{
      assert.deepEqual(checkStackReading(seed,sessionId,sample.physical),reading)
      assert.deepEqual(sample.data.board,board);assert.deepEqual(sample.data.observation.heat,observation.heat)
    }
    assert(lines.length)
    let made:RoutedSample
    if(resume){
      made={...before,ids:resume.ids}
      await log('stack-route-retained',made)
    }else{
      await log('intent-stack-route',{reading,plan,input,expected,before})
      stage='/stack/route/write'
      await checkSource()
      made=await invoke(`${unchanged(before.data)}${identities(ownedIds(placed))}
      const viaIds=[],stitchIds=[],lineIds=[];
      const drill=async(items,ids)=>{for(const v of items){
        await check();add(ids,await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.hole,v.diameter,0));
      }};
      await drill(${JSON.stringify(vias)},viaIds);await drill(${JSON.stringify(stitches)},stitchIds);
      for(const l of ${JSON.stringify(lines)}){
        await check();add(lineIds,await eda.pcb_PrimitiveLine.create(l.net,l.layer,l.x1,l.y1,l.x2,l.y2,l.width));
      }
      await check();return {ids:{lineIds,viaIds,stitchIds},data:await snapshot(),physical};`) as RoutedSample
      await log('stack-routed',made);same(made);assert.deepEqual(made.data.observation,observation)
    }
    const copper=bindStackCopper(placed,expected,made.data,made.ids)
    const owned=[...ownedIds(placed),...[...copper.lines,...copper.vias,...copper.stitches].map(p=>p.id)]
    stage='/stack/pour/write'
    await log('intent-stack-pour',{reading,intent,owned});await checkSource()
    const poured=await invoke(`${unchanged(made.data)}${identities(owned)}
      const regionIds=[],pourIds=[];
      for(const q of ${JSON.stringify(intent.regions)}){
        const shape=await eda.pcb_MathPolygon.createPolygon(q.source);await check();
        add(regionIds,await eda.pcb_PrimitiveRegion.create(q.layer,shape,q.rules,q.name,q.lineWidth,false));
      }
      for(const q of ${JSON.stringify(intent.pours)}){
        const shape=await eda.pcb_MathPolygon.createPolygon(q.source);await check();
        add(pourIds,await eda.pcb_PrimitivePour.create(q.net,q.layer,shape,q.fillMethod,q.preserveSilos,q.name,q.priority,q.lineWidth,false));
      }
      await check();const rebuilt=await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer(${JSON.stringify(intent.pours.map(p=>p.layer))});
      await check();return {ids:{regionIds,pourIds},rebuilt:rebuilt.map(pouredItem).sort(byId),data:await snapshot(),physical};`) as Sample & {ids:PourIds,rebuilt:unknown}
    await log('stack-poured',poured);same(poured)
    assert.deepEqual(poured.data.copper,made.data.copper);assert.deepEqual(poured.rebuilt,poured.data.observation.poured)
    const ids={...made.ids,...poured.ids,lineIds:copper.lines.map(l=>l.id)},raw=poured.data
    const observed=inspectStackPour(plan,input,placed,expected,raw,ids)
    const report=verifyStackReturn(plan,input,observed);if(!report.ok)return report
    stage='/stack/route/save'
    await log('intent-stack-save',{reading,ids,report:report.value});await checkSource()
    const saved=await invoke(`${pourChecks}
      if(drc!==true||ratlines!==0||!complete)return {ok:false,drc:drc===true,complete,ratlines};
      ${unchanged(raw)}
      const ok=await eda.pcb_Document.save();await check();return {ok:ok===true,drc,complete,ratlines,physical};`) as Checks & {ok:boolean,physical:PhysicalReading}
    await log('stack-saved',saved)
    const {physical,...status}=saved;assert.deepEqual(status,{ok:true,...passed})
    assert.deepEqual(checkStackReading(seed,sessionId,physical),reading)
    const {signalEvidence}=options
    const checked=await readStackRoutedPcb(target,{plan,input,placed,reading,raw,ids,observed,report:report.value,...passed,
      ...(signalEvidence?{signalEvidence}:{})},{read,sessionId})
    if(checked.ok)await log('stack-route-verified',checked.value)
    return checked
  }catch(e){return pairFailure(e)??routeFailure(e)??failed(stage)}
}

/** Both the post-save and independent reopen use this read-only gate. The owner
 * distinguishes their sessions and closes the active project before reopening. */
export async function readStackRoutedPcb(original:PcbTarget,previous:StackRoutedBoard,
  {read,sessionId}:Reader):Promise<Gate<StackRoutedBoard>>{
  try{
    const {target,saved}=structuredClone({target:original,saved:previous})
    const prior=verifyStackRoutedBoard(target,saved);if(!prior.ok)return prior
    const source=await pcbSource(target,read);if(!source.ok)return source
    const actual=await readSingleEnded(read,`${scope(target,saved.plan)}
      const data=await snapshot();${pourChecks}
      if(JSON.stringify(data)!==JSON.stringify(await snapshot()))return null;
      return {data,physical,drc,complete,ratlines};`) as Sample & Checks
    const {drc,complete,ratlines,physical,data}=actual
    assert.deepEqual({drc,complete,ratlines},passed)
    const reading=checkStackReading(target.stack!,sessionId,physical)
    assert.deepEqual(verifyPlacedBoard(target,saved.placed.request,source.value,data.board),saved.placed)
    const normalized=normalizeReadback(saved,data)
    comparePour(normalized,saved.observed)
    const checked=verifyStackReturn(saved.plan,saved.input,normalized);if(!checked.ok)return checked
    assert.deepEqual(checked.value,saved.report)
    return {ok:true,value:{...saved,reading,raw:data,observed:normalized,report:checked.value},warnings:checked.warnings}
  }catch(e){return pairFailure(e)??routeFailure(e)??failed('/stack/route/read')}
}

function normalizeReadback(saved:StackRoutedBoard,raw:StackData){
  const bound=bindLines(saved.observed.lines,raw.copper.lines)
  assert.deepEqual(bound.map(l=>l.id),saved.ids.lineIds)
  const holes=({copper}:StackData)=>copper.vias.map(v=>({...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)}))
  assert.deepEqual(holes(raw),holes(saved.raw))
  assert.deepEqual(raw.observation.heat,saved.raw.observation.heat)
  assert.deepEqual(raw.observation.regions,saved.raw.observation.regions)
  const {pours,poured}=raw.observation,{lines,vias,stitches}=saved.observed
  return normalizeStackPour(saved.plan,saved.input,{lines,vias,stitches,pours,poured})
}
