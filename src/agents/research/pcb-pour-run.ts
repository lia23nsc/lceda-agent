import assert from 'node:assert/strict'
import {checkSingleEnded,pairFailure,readSingleEnded} from './pcb-differential.ts'
import {reject,type Gate} from './fact.ts'
import {verifyPlacedBoard} from './pcb-place-run.ts'
import {planGround,verifyGround,verifyPadConnections,verifyPourOutlines,type GroundedBoard,type PourObservation,type PourPolicy} from './pcb-pour.ts'
import {inspectRoute,readRoutedPcb,routeChecks,routeMeasure,type Measurement,type RoutedBoard} from './pcb-route-run.ts'
import {pcbScope,pcbSource,type PcbTarget} from './pcb-transfer.ts'

type Read=(code:string)=>Promise<unknown>
type IO={read:Read,record:(name:string,data:unknown)=>void}
type State=Measurement & {observation:PourObservation}

/** SDK Poured fills use 10 mil units. Prove the scale on both faces against real return pads. */
export function normalizePour(raw:PourObservation,board:RoutedBoard):PourObservation{
  const o=structuredClone(raw)
  if(!o.poured.some(p=>p.id===p.parent))return o
  const net=board.placed.placement.capacitors[0].ground
  const pads=board.placed.placement.snapshot.parts.flatMap(p=>p.pads).filter(p=>p.net===net)
  assert(o.pours.every(p=>p.lineWidth===0.2))
  for(const p of o.poured){
    const anchored=(scale:number)=>p.fills.some(f=>!f.fill&&f.path.some(([x,y])=>typeof x==='number'&&typeof y==='number'&&
      pads.some(q=>(q.layer===12||q.layer===p.layer)&&Math.hypot(q.x-x*scale,q.y-y*scale)<1e-7)))
    assert(p.id===p.parent&&anchored(10)&&!anchored(1))
    for(const f of p.fills){
      assert(f.lineWidth===(f.fill?0:1));f.lineWidth=f.fill?8:10
      f.path=f.path.map(path=>path.map((v,i)=>typeof v==='number'&&path[i-1]!=='ARC'?v*10:v))
    }
  }
  verifyPourOutlines(o)
  return o
}

/** Reopened SDK paths can differ by ~1e-13 mil/degrees. Check all IDs, widths and commands exactly. */
type Fills={poured:{fills:PourObservation['poured'][number]['fills']}[]}
export function comparePour<T extends Fills>(actual:T,saved:T){
  const copy=structuredClone(actual)
  for(const [i,p] of copy.poured.entries())for(const [j,f] of p.fills.entries()){
    const expected=saved.poured[i].fills[j].path
    for(const [k,path] of f.path.entries())for(const [t,v] of path.entries()){
      const other=expected[k][t]
      if(typeof v==='number'&&typeof other==='number'&&Math.abs(v-other)<=1e-12)path[t]=other
    }
  }
  assert.deepEqual(copy,saved)
}

function observe(net:string|readonly string[]){return `${routeMeasure(true)}
  const byId=(a,b)=>a.id.localeCompare(b.id),id=p=>field(p,'PrimitiveId');
  const poly=p=>({id:id(p),layer:field(p,'Layer'),source:field(p,'ComplexPolygon').getSource(),lineWidth:field(p,'LineWidth')});
  const pouredItem=p=>({id:id(p),parent:field(p,'PourPrimitiveId'),layer:field(p,'Layer'),
    fills:field(p,'PourFills').map(f=>({id:f.id,fill:f.fill,lineWidth:f.lineWidth,path:f.path.getSourceStrictComplex()})).sort(byId)});
  const snapshot=async()=>{
    const raw=await measure();
    const regions=(await eda.pcb_PrimitiveRegion.getAll()).map(p=>({...poly(p),name:field(p,'RegionName'),rules:field(p,'RuleType')})).sort(byId);
    const pours=(await eda.pcb_PrimitivePour.getAll()).map(p=>({...poly(p),name:field(p,'PourName'),net:field(p,'Net'),
      priority:field(p,'PourPriority'),preserveSilos:field(p,'PreserveSilos'),fillMethod:field(p,'PourFillMethod')})).sort(byId);
    const poured=(await eda.pcb_PrimitivePoured.getAll()).map(pouredItem).sort(byId);
    const heat=(await eda.pcb_PrimitivePad.getAll()).filter(p=>${JSON.stringify(typeof net==='string'?[net]:net)}.includes(field(p,'Net'))).map(p=>{
      const h=field(p,'HeatWelding');
      ${typeof net==='string'?'':`if(h&&(Array.isArray(h)||Object.values(h).some(v=>v&&typeof v==='object')||
        Object.keys(h).some(k=>/layer/i.test(k))))throw Error('layer-specific heat');`}
      return {id:id(p),connection:h===null?null:h?.connectionMethod};
    }).sort(byId);
    await check();return {...raw,observation:{pours,regions,poured,heat}};
  };`}

export {observe as pourMeasure,checks as pourChecks}
const checks=`${routeChecks}
  const detail=await eda.pcb_Drc.checkDetailed();await check();
  const complete=detail?.state==='passed'&&detail.failedItems===0&&detail.totalCount===0&&
    Array.isArray(detail.violations)&&detail.violations.length===0;`

function unchanged(state:State){return `
  if(JSON.stringify(await snapshot())!==${JSON.stringify(JSON.stringify(state))})throw Error('changed');
  await check();`}

function verifyRoute(target:PcbTarget,previous:RoutedBoard,data:Measurement,source:{ids:Map<string,string>,nets:Map<string,string>},stitchIds:string[]=[]){
  const {placed,rules,route,lines,vias}=previous
  assert.deepEqual(verifyPlacedBoard(target,placed.request,source,data.board),placed)
  const original=new Map(data.copper.vias.map(v=>[v.id,v]))
  assert(original.size===data.copper.vias.length)
  const stitches=stitchIds.map(id=>{const v=original.get(id);assert(v&&original.delete(id));return v})
  const copper={lines:data.copper.lines,vias:[...original.values()]}
  const actual=inspectRoute(placed,rules,route,copper,lines.map(l=>l.id),vias.map(v=>v.id))
  assert.deepEqual({...actual,drc:true,ratlines:0},previous)
  return stitches
}

/** Non-retrying invocation on a routed board with no pre-existing pours, regions or fills. */
export async function pourGround(original:PcbTarget,previous:RoutedBoard,options:PourPolicy,{read,record}:IO):Promise<Gate<GroundedBoard>>{
  let stage='/pcb/pour/before'
  try{
    const {target,board,policy}=structuredClone({target:original,board:previous,policy:options})
    const plan=planGround(board,policy);if(!plan.ok)return plan
    const routed=await readRoutedPcb(target,board,read);if(!routed.ok)return routed
    const source=await pcbSource(target,read);if(!source.ok)return source
    const code=pcbScope(target,true)+observe(plan.value.pours[0].net)
    const before=await readSingleEnded(read,code+'return snapshot();') as State
    verifyRoute(target,board,before,source.value)
    const {regions,pours,poured}=before.observation
    assert(!regions.length&&!pours.length&&!poured.length)
    verifyPadConnections(board,plan.value.pours[0].net,before.observation.heat)
    await record('intent-pcb-pour',structuredClone({policy,plan:plan.value,before}))
    stage='/pcb/pour/write'
    assert.deepEqual(await pcbSource(target,read),source)
    const {placed,lines,vias}=board,parts=placed.placement.snapshot.parts
    const owned=[placed.outline,...placed.attributes,...parts,...parts.flatMap(p=>p.pads),...lines,...vias].map(o=>o.id)
    const made=await readSingleEnded(read,`${code}${unchanged(before)}
      const regionIds=[],pourIds=[],stitchIds=[],seen=new Set(${JSON.stringify(owned)});
      const add=(ids,p)=>{const k=id(p);if(!k.trim()||seen.has(k))throw Error('identity');seen.add(k);ids.push(k);};
      for(const v of ${JSON.stringify(plan.value.stitches)}){
        await check();add(stitchIds,await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.hole,v.diameter,0));await check();
      }
      for(const q of ${JSON.stringify(plan.value.regions)}){
        const shape=await eda.pcb_MathPolygon.createPolygon(q.source);await check();
        add(regionIds,await eda.pcb_PrimitiveRegion.create(q.layer,shape,q.rules,q.name,q.lineWidth,false));
      }
      for(const q of ${JSON.stringify(plan.value.pours)}){
        const shape=await eda.pcb_MathPolygon.createPolygon(q.source);await check();
        add(pourIds,await eda.pcb_PrimitivePour.create(q.net,q.layer,shape,q.fillMethod,q.preserveSilos,q.name,q.priority,q.lineWidth,false));
      }
      await check();const rebuilt=await eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer([1,2]);await check();
      return {regionIds,pourIds,stitchIds,rebuilt:rebuilt.map(pouredItem).sort(byId),data:await snapshot()};`) as {
        regionIds:string[],pourIds:string[],stitchIds:string[],rebuilt:PourObservation['poured'],data:State}
    await record('pcb-poured',structuredClone(made))
    const stitches=verifyRoute(target,board,made.data,source.value,made.stitchIds)
    assert.deepEqual(made.data.observation.heat,before.observation.heat)
    assert.deepEqual(made.rebuilt,made.data.observation.poured)
    const observation=normalizePour(made.data.observation,board)
    const report=verifyGround(board,policy,observation,stitches,made);if(!report.ok)return report
    stage='/pcb/pour/save'
    await record('intent-pcb-pour-save',structuredClone({pcbUuid:target.pcbUuid,report:report.value,pourIds:made.pourIds,stitchIds:made.stitchIds}))
    assert.deepEqual(await pcbSource(target,read),source)
    const saved=await readSingleEnded(read,`${code}${checks}
      if(drc!==true||ratlines!==0||!complete)return {ok:false,drc:drc===true,complete,ratlines};
      ${unchanged(made.data)}
      const ok=await eda.pcb_Document.save();await check();return {ok:ok===true,drc,complete,ratlines};`)
    await record('pcb-pour-saved',structuredClone(saved))
    assert.deepEqual(saved,{ok:true,drc:true,complete:true,ratlines:0})
    const checked=await readGroundedPcb(target,{...board,ground:{policy,observation,report:report.value,stitches}},read)
    if(checked.ok)await record('pcb-pour-verified',structuredClone(checked.value))
    return checked
  }catch(e){return pairFailure(e)??reject('PCB_POUR_UNVERIFIED',stage,'operator','铺铜身份、重建、完整 DRC、飞线或保存结果不确定，请核对原工程，禁止重放')}
}

/** Includes independent reopen. Never rebuild copper when gathering verification evidence. */
export async function readGroundedPcb(original:PcbTarget,previous:GroundedBoard,read:Read):Promise<Gate<GroundedBoard>>{
  try{
    const {target,saved}=structuredClone({target:original,saved:previous}),{ground,...board}=saved
    const signals=checkSingleEnded(target.input.design.compiled);if(!signals.ok)return signals
    const source=await pcbSource(target,read);if(!source.ok)return source
    const actual=await readSingleEnded(read,`${pcbScope(target,true)}${observe(ground.report.net)}
      const data=await snapshot();${checks}
      if(drc!==true||ratlines!==0||!complete||JSON.stringify(data)!==JSON.stringify(await snapshot()))return null;
      return data;`) as State
    const stitches=verifyRoute(target,board,actual,source.value,ground.stitches.map(v=>v.id))
    assert.deepEqual(stitches,ground.stitches)
    const observation=normalizePour(actual.observation,board)
    comparePour(observation,ground.observation)
    const report=verifyGround(board,ground.policy,observation,stitches);if(!report.ok)return report
    assert.deepEqual(report.value,ground.report)
    return {ok:true,value:saved,warnings:[]}
  }catch(e){return pairFailure(e)??reject('PCB_POUR_UNVERIFIED','/pcb/pour/read','operator','地铜回读、原线路、完整 DRC 或飞线证据不符')}
}
