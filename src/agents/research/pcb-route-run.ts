import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {checkSingleEnded,pairFailure,readSingleEnded} from './pcb-differential.ts'
import {pcbInventory,verifyPlacedBoard,type Observed,type PlacedBoard} from './pcb-place-run.ts'
import {planRoutes,verifyRoutes,type RoutePlan,type RouteRules,type Trace,type Via} from './pcb-route.ts'
import {routeCoordinate} from './pcb-route-check.ts'
import type {PourPolicy} from './pcb-pour.ts'
import {pcbScope,pcbSource,type PcbTarget} from './pcb-transfer.ts'

type Copper={lines:(Trace & {id:string})[],vias:(Via & {id:string,type:0,blind:null|''})[]}
export type RoutedBoard=Copper & {placed:PlacedBoard,rules:RouteRules,route:RoutePlan,drc:true,ratlines:0}
type Measurement={board:Observed,copper:Copper}
type Read=(code:string)=>Promise<unknown>
type IO={read:Read,record:(name:string,data:unknown)=>void}

// Preserve raw SDK identities and the span evidence separately from the router's geometry.
export function routeMeasure(withPour=false){return `${pcbInventory(true,withPour)}
  const measure=async()=>{
    const board=await inventory(),byId=(a,b)=>a.id.localeCompare(b.id);
    const lines=(await eda.pcb_PrimitiveLine.getAll()).map(p=>({id:field(p,'PrimitiveId'),net:field(p,'Net'),
      layer:field(p,'Layer'),width:field(p,'LineWidth'),x1:field(p,'StartX'),y1:field(p,'StartY'),
      x2:field(p,'EndX'),y2:field(p,'EndY')})).sort(byId);
    const vias=(await eda.pcb_PrimitiveVia.getAll()).map(p=>({id:field(p,'PrimitiveId'),net:field(p,'Net'),
      x:field(p,'X'),y:field(p,'Y'),diameter:field(p,'Diameter'),hole:field(p,'HoleDiameter'),
      type:field(p,'ViaType'),blind:field(p,'DesignRuleBlindViaName')})).sort(byId);
    await check();return {board,copper:{lines,vias}};
  };`}
const measure=routeMeasure()
export {checks as routeChecks,inspect as inspectRoute,type Measurement,bindLines,ownedIds}

// A zero-length first page is insufficient if there is a cursor or an inconsistent total.
const checks=`
  const drc=await eda.pcb_Drc.check(true,false,false);await check();
  const rats=await eda.pcb_Document.getRatlines();await check();
  const ratlines=Array.isArray(rats?.items)&&rats.hasMore===false&&rats.nextCursor===undefined&&
    (rats.total===undefined||rats.total===rats.items.length)?rats.items.length:null;`

function unchanged(data:Measurement){return `
  if(JSON.stringify(await measure())!==${JSON.stringify(JSON.stringify(data))})throw Error('changed');
  await check();`}

function ownedIds({attributes,outline,placement}:PlacedBoard){
  return [outline.id,...attributes.map(a=>a.id),...placement.snapshot.parts.flatMap(p=>[p.id,...p.pads.map(a=>a.id)])]
}

// SDK junction edits can replace and reverse lines. Consume exactly one measured segment per planned edge.
function bindLines(expected:Trace[],observed:Copper['lines']){
  const key=({net,layer,width,x1,y1,x2,y2}:Trace)=>JSON.stringify([net,layer,width,
    ...[[x1,y1].map(routeCoordinate),[x2,y2].map(routeCoordinate)].sort()])
  const byEdge=new Map(observed.map(l=>[key(l),l]))
  assert(byEdge.size===observed.length&&observed.length===expected.length)
  return expected.map(t=>{
    const edge=key(t),l=byEdge.get(edge)
    assert(l&&byEdge.delete(edge))
    return routeCoordinate(l.x1)===t.x1&&routeCoordinate(l.y1)===t.y1?l:{...l,x1:l.x2,y1:l.y2,x2:l.x1,y2:l.y1}
  })
}

function inspect(placed:PlacedBoard,rules:RouteRules,expected:RoutePlan,copper:Copper,lineIds:string[],viaIds:string[],mode:'created'|'frozen'='frozen'){
  const known=[...ownedIds(placed),...viaIds]
  const unique=(ids:string[])=>assert(ids.every(id=>typeof id==='string'&&id.trim())&&new Set(ids).size===ids.length)
  unique([...known,...lineIds])
  const lines=bindLines(expected.lines,copper.lines),actualIds=lines.map(l=>l.id)
  assert(lineIds.length===lines.length)
  if(mode==='created')unique([...known,...actualIds])
  else assert.deepEqual(actualIds,lineIds)
  const byId=new Map(copper.vias.map(v=>[v.id,v]))
  assert(byId.size===copper.vias.length&&byId.size===viaIds.length)
  const vias=viaIds.map(id=>{const v=byId.get(id);assert(v);return v})
  assert(vias.every(v=>v.type===0&&(v.blind===null||v.blind==='')))
  const actual=verifyRoutes({placement:placed.placement,board:placed.request.board,rules},{
    lines:lines.map(({id,...trace})=>trace),vias:vias.map(({id,type,blind,...via})=>via)})
  assert(actual.ok);assert.deepEqual(actual.value,expected)
  return {placed,rules,route:actual.value,lines:actual.value.lines.map((l,i)=>({...l,id:actualIds[i]})),
    vias:actual.value.vias.map((v,i)=>({...vias[i],...v}))}
}

/** Only route a verified, empty placement. The owner supplies exclusive records and a non-retrying SDK invoke. */
export async function routePcb(original:PcbTarget,previous:PlacedBoard,options:RouteRules,{read,record}:IO,policy?:PourPolicy):Promise<Gate<RoutedBoard>>{
  let stage='/pcb/routes'
  try{
    const {target,placed,rules,ground}=structuredClone({target:original,placed:previous,rules:options,ground:policy})
    const signals=checkSingleEnded(target.input.design.compiled)
    if(!signals.ok)return signals
    const source=await pcbSource(target,read)
    if(!source.ok)return source
    const code=pcbScope(target,true)+measure
    const before=await readSingleEnded(read,code+'return measure();') as Measurement
    assert.deepEqual(verifyPlacedBoard(target,placed.request,source.value,before.board),placed)
    assert.deepEqual(before.copper,{lines:[],vias:[]})
    const returnRouting=ground?'thermal':undefined
    const plan=planRoutes({placement:placed.placement,board:placed.request.board,rules},ground,returnRouting)
    if(!plan.ok)return plan
    const {lines,vias}=plan.value
    assert(lines.length)
    await record('intent-pcb-route',structuredClone({placed,rules,lines,vias,...(ground?{ground,returnRouting}:{})}))
    stage='/pcb/routes/write'
    assert.deepEqual(await pcbSource(target,read),source)
    const made=await readSingleEnded(read,`${code}${unchanged(before)}
      const seen=new Set(${JSON.stringify(ownedIds(placed))}),lineIds=[],viaIds=[];
      const add=(ids,item)=>{
        const id=field(item,'PrimitiveId');
        if(!id.trim()||seen.has(id))throw Error('identity');seen.add(id);ids.push(id);
      };
      for(const v of ${JSON.stringify(vias)}){
        await check();add(viaIds,await eda.pcb_PrimitiveVia.create(v.net,v.x,v.y,v.hole,v.diameter,0));
      }
      for(const l of ${JSON.stringify(lines)}){
        await check();add(lineIds,await eda.pcb_PrimitiveLine.create(l.net,l.layer,l.x1,l.y1,l.x2,l.y2,l.width));
      }
      await check();return {lineIds,viaIds,data:await measure()};`) as {lineIds:string[],viaIds:string[],data:Measurement}
    await record('pcb-routed',structuredClone(made))
    assert.deepEqual(made.data.board,before.board)
    const result=inspect(placed,rules,plan.value,made.data.copper,made.lineIds,made.viaIds,'created')
    stage='/pcb/routes/save'
    await record('intent-pcb-route-save',structuredClone({pcbUuid:target.pcbUuid,lineIds:result.lines.map(l=>l.id),viaIds:made.viaIds}))
    assert.deepEqual(await pcbSource(target,read),source)
    const saved=await readSingleEnded(read,`${code}${checks}
      if(drc!==true||ratlines!==0)return {ok:false,drc:drc===true,ratlines};
      ${unchanged(made.data)}
      const ok=await eda.pcb_Document.save();await check();return {ok:ok===true,drc,ratlines};`)
    await record('pcb-route-saved',structuredClone(saved))
    assert.deepEqual(saved,{ok:true,drc:true,ratlines:0} as const)
    stage='/pcb/routes/saved'
    const verified=await readRoutedPcb(target,{...result,drc:saved.drc,ratlines:saved.ratlines},read)
    if(verified.ok)await record('pcb-route-verified',structuredClone(verified.value))
    return verified
  }catch(e){return pairFailure(e)??reject('PCB_ROUTE_UNVERIFIED',stage,'operator','未核实板层、走线、过孔、官方 DRC、飞线或保存结果，禁止重放')}
}

/** Read only, including when called from an independently reopened session. */
export async function readRoutedPcb(original:PcbTarget,previous:RoutedBoard,read:Read):Promise<Gate<RoutedBoard>>{
  try{
    const {target,saved}=structuredClone({target:original,saved:previous})
    const signals=checkSingleEnded(target.input.design.compiled)
    if(!signals.ok)return signals
    const source=await pcbSource(target,read)
    if(!source.ok)return source
    const {placed,rules,route}=saved
    const actual=await readSingleEnded(read,`${pcbScope(target,true)}${measure}
      const data=await measure();${checks}
      if(JSON.stringify(data)!==JSON.stringify(await measure()))return null;
      return {...data,drc,ratlines};`) as Measurement & {drc:unknown,ratlines:unknown}
    const {drc,ratlines}=actual
    assert(drc===true&&ratlines===0)
    assert.deepEqual(verifyPlacedBoard(target,placed.request,source.value,actual.board),placed)
    const result:RoutedBoard={...inspect(placed,rules,route,actual.copper,saved.lines.map(l=>l.id),saved.vias.map(v=>v.id)),drc,ratlines}
    assert.deepEqual(result,saved)
    return {ok:true,value:result,warnings:[]}
  }catch(e){return pairFailure(e)??reject('PCB_ROUTE_UNVERIFIED','/pcb/routes/read','operator','回读布局、铜线、过孔、官方 DRC 或零飞线不符')}
}
