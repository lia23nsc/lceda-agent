import assert from 'node:assert/strict'
import {reject,type Gate} from './fact.ts'
import {planPlacement,verifyPlacement,type Placement,type PlacementInput} from './pcb-placement.ts'
import {inspectPcb,pcbObservation,pcbScope,pcbSource,type PcbObservation,type PcbTarget} from './pcb-transfer.ts'

export type PlaceRequest=Pick<PlacementInput,'snapshot'|'board'|'ports'|'sides'>
type Outline={id:string,source:(number|string)[],width:number,net:string,layer:number}
type Attribute={id:string,parent:string,key:string,layer:number,ref:string|null}
export type Observed={raw:PcbObservation,attributes:Attribute[],outlines:Outline[]}
type OutlineReceipt={id:string,data:Observed}
export type PlacedBoard={request:PlaceRequest,placement:Placement,outline:Outline,attributes:Attribute[],ids:[string,string][]}
type Read=(code:string)=>Promise<unknown>
type IO={read:Read,record:(name:string,data:unknown)=>void}

function path({minX,minY,maxX,maxY}:PlaceRequest['board']){
  return [minX,maxY,'L',maxX,maxY,maxX,minY,minX,minY,minX,maxY]
}

// Only the new rectangular board outline and component-owned attributes belong on this unrouted board.
export function pcbInventory(allowTracks=false,withPour=false){return `${pcbObservation}
  const inventory=async()=>{
    const allowed=['Polyline'${allowTracks?",'Line','Via'":''}${allowTracks&&withPour?",'Region','Pour','Poured'":''}];
    await empty([...routes.filter(k=>!allowed.includes(k)),'String','Object','Image','Dimension']);
    const outlines=(await eda.pcb_PrimitivePolyline.getAll()).map(l=>({id:field(l,'PrimitiveId'),
      source:field(l,'Polygon').getSource(),width:field(l,'LineWidth'),net:field(l,'Net'),layer:field(l,'Layer')}));
    for(const line of outlines)if(line.layer===11&&line.net===null)line.net='';
    const attributes=(await eda.pcb_PrimitiveAttribute.getAll()).map(a=>({id:field(a,'PrimitiveId'),
      parent:field(a,'ParentPrimitiveId'),key:field(a,'Key'),layer:field(a,'Layer'),
      ref:field(a,'Key')==='Designator'?field(a,'Value'):null})).sort((a,b)=>a.id.localeCompare(b.id));
    if(!(await eda.pcb_PrimitiveComponent.getAll()).every(c=>field(c,'PrimitiveLock')===false))throw Error('lock');
    const raw=await observe();
    return {raw,attributes,outlines};
  };`}
const inventory=pcbInventory()

// The exact state that the host authorized must still be present in the same invocation as each write phase.
function unchanged(state:Observed){return `
  if(JSON.stringify(await inventory())!==${JSON.stringify(JSON.stringify(state))})throw Error('changed');
  await check();`}

type Move=Placement['moves'][number]
export function moveComponents(previous:Move[],moves:Move[]){return `
  const old=${JSON.stringify(previous)};
  const samePose=(c,m)=>c.layer===m.layer&&Math.abs(c.x-m.x)<=0.04&&Math.abs(c.y-m.y)<=0.04&&(c.rotation-m.rotation)%360===0;
  for(const {id,ref,x,y,rotation,layer=1} of ${JSON.stringify(moves)}){
    const get=async()=>{
      const c=await eda.pcb_PrimitiveComponent.get(id);
      if(field(c,'PrimitiveId')!==id||field(c,'Designator')!==ref||field(c,'PrimitiveLock')!==false)throw Error('identity');
      return pose(c);
    };
    const before=await get(),m={x,y,rotation,layer};
    if(!samePose(before,old.find(c=>c.id===id)))throw Error('stale');
    await check();
    if(before.layer===layer&&before.x===x&&before.y===y&&(before.rotation-rotation)%360===0)continue;
    const change=before.layer===layer?{x,y,rotation}:m;
    if(!await eda.pcb_PrimitiveComponent.modify(id,change))throw Error('move');
    await check();if(!samePose(await get(),m))throw Error('pose');
  }`}

// A fresh import starts on top. Only the three observed component silkscreen attributes follow a flip.
export function placedAttributes(before:Attribute[],moves:Move[]){
  const flipped=new Set(moves.filter(m=>m.layer===2).map(m=>m.id))
  return before.map(a=>{
    if(!flipped.has(a.parent))return a
    assert(a.layer===3&&['Designator','Device','Footprint'].includes(a.key))
    return {...a,layer:4}
  })
}

function inspect(data:Observed,target:PcbTarget,source:{ids:Map<string,string>,nets:Map<string,string>}){
  const {snapshot,changes}=inspectPcb(target,data.raw,source.ids,source.nets)
  assert(!changes.length)
  const owners=new Map(snapshot.parts.map(p=>[p.id,p.ref]))
  const ids=[...owners.keys(),...data.raw.pads.map(p=>p.id),...data.attributes.map(a=>a.id),...data.outlines.map(o=>o.id)]
  assert(ids.every(id=>id.trim())&&new Set(ids).size===ids.length)
  assert(data.attributes.every(a=>owners.has(a.parent)&&a.key.trim()&&Number.isInteger(a.layer)&&
    (a.key!=='Designator'||owners.get(a.parent)===a.ref)))
  return snapshot
}

function placementInput({input:{design,modules},stack}:PcbTarget,request:PlaceRequest):PlacementInput{
  return {...request,design,modules,stack}
}

function verify(target:PcbTarget,request:PlaceRequest,source:{ids:Map<string,string>,nets:Map<string,string>},data:Observed){
  const snapshot=inspect(data,target,source),{attributes,outlines:[outline]}=data
  assert.deepEqual(data.outlines,[{id:outline.id,net:'',layer:11,width:10,source:path(request.board)}])
  const verified=verifyPlacement(placementInput(target,request),snapshot)
  assert(verified.ok)
  return {request,placement:verified.value,outline,attributes,ids:[...source.ids].sort(([a],[b])=>a.localeCompare(b))}
}
export {verify as verifyPlacedBoard}

/** One import, one new outline, absolute poses and one save. The owner must use non-retrying invoke and exclusive records. */
export async function placePcb(original:PcbTarget,options:PlaceRequest,{read,record}:IO,prior?:OutlineReceipt):Promise<Gate<PlacedBoard>>{
  let stage='/pcb/placement'
  try{
    const {target,request,resume}=structuredClone({target:original,request:options,resume:prior})
    const plan=planPlacement(placementInput(target,request))
    if(!plan.ok)return plan
    const source=await pcbSource(target,read)
    if(!source.ok)return source
    const checkSource=async()=>assert.deepEqual(await pcbSource(target,read),source)
    const code=pcbScope(target)+inventory,probe=code+'return inventory();'
    const before=await read(probe) as Observed
    assert.deepEqual(inspect(before,target,source.value),request.snapshot)
    assert.equal(before.outlines.length,resume?1:0)
    const {moves}=plan.value,sourcePath=path(request.board),attributes=placedAttributes(before.attributes,moves)
    if(resume){
      // Older SDK receipts contain null for an unconnected outline. Never infer an absent outline or repeat its creation.
      const [line]=resume.data.outlines
      if(line.layer===11&&line.net===null)line.net=''
      assert.deepEqual(resume.data,before)
      assert.deepEqual(before.outlines,[{id:resume.id,net:'',layer:11,width:10,source:sourcePath}])
    }
    await record(resume?'intent-pcb-resume':'intent-pcb-place',structuredClone({request,moves,sourcePath,before}))
    await checkSource()
    stage='/pcb/outline'
    const outline=resume??await read(`${code}
      const source=${JSON.stringify(sourcePath)},polygon=await eda.pcb_MathPolygon.createPolygon(source);
      ${unchanged(before)}
      const made=await eda.pcb_PrimitivePolyline.create('',11,polygon,10,false);
      await check();return {id:field(made,'PrimitiveId'),data:await inventory()};`) as OutlineReceipt
    await record(resume?'pcb-outline-verified':'pcb-outline',structuredClone(outline))
    const expected={id:outline.id,net:'',layer:11,width:10,source:sourcePath}
    assert(outline.id.trim())
    assert.deepEqual(outline.data,{...before,outlines:[expected]})
    inspect(outline.data,target,source.value)
    stage='/pcb/move'
    await checkSource()
    const moved=await read(`${code}${unchanged(outline.data)}
      ${moveComponents(before.raw.components,moves)}
      return inventory();`) as Observed
    await record('pcb-moved',structuredClone(moved))
    const actual=verify(target,request,source.value,moved)
    assert.deepEqual(actual.outline,expected)
    assert.deepEqual(moved.attributes,attributes)
    stage='/pcb/save'
    await record('intent-pcb-save',{projectId:request.snapshot.projectId,pcbUuid:target.pcbUuid,outlineId:outline.id})
    await checkSource()
    const saved=await read(`${code}${unchanged(moved)}
      const ok=await eda.pcb_Document.save();await check();return ok===true;`)
    await record('pcb-saved',{ok:saved})
    assert(saved===true)
    stage='/pcb/saved-placement'
    const result=await readPlacedPcb(target,actual,read)
    if(result.ok)await record('pcb-placement',structuredClone(result.value))
    return result
  }catch{return reject('PCB_PLACE_UNVERIFIED',stage,'operator','板框、器件布局或保存结果未核实，禁止重复写入')}
}

/** Reacquire both schematic and PCB evidence, including after the owner reopens the project. Never move, save or repair. */
export async function readPlacedPcb(original:PcbTarget,placed:PlacedBoard,read:Read):Promise<Gate<PlacedBoard>>{
  try{
    const {target,saved}=structuredClone({target:original,saved:placed})
    const source=await pcbSource(target,read)
    if(!source.ok)return source
    const data=await read(pcbScope(target)+inventory+'return inventory();') as Observed
    const actual=verify(target,saved.request,source.value,data)
    // Recompute both reports before comparing the persisted geometry. Only the component origin and
    // bounding box exhibit sub-micro-mil drift on reopen. Pads, attributes, outline and IDs stay exact.
    const previous=verifyPlacement(placementInput(target,saved.request),saved.placement.snapshot)
    assert(previous.ok)
    assert.deepEqual(previous.value,saved.placement)
    const snapshot=structuredClone(actual.placement.snapshot)
    for(const [i,p] of snapshot.parts.entries()){
      const old=saved.placement.snapshot.parts[i]
      for(const key of ['x','y'] as const){
        assert(Math.abs(p[key]-old[key])<=1e-6)
        p[key]=old[key]
      }
      for(const key of ['minX','minY','maxX','maxY'] as const){
        assert(Math.abs(p.bbox[key]-old.bbox[key])<=1e-6)
        p.bbox[key]=old.bbox[key]
      }
    }
    assert.deepEqual({...actual,placement:{...actual.placement,snapshot,thermal:previous.value.thermal}},saved)
    return {ok:true,value:actual,warnings:[]}
  }catch{return reject('PCB_PLACE_UNVERIFIED','/pcb/read-placement','operator','重读原理图、PCB、板框或实际逐焊盘布局与核准结果不符')}
}
