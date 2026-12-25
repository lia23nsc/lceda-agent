import assert from 'node:assert/strict'
import type {Box} from '../../lceda/body-collision.ts'
import {auditPads} from '../../lceda/footprint-audit.ts'
import {analyzeLayers,TWO_LAYER_GUARD_JS,type LayerEvidence} from '../../lceda/pcb-layers.ts'
import {pageGuard} from '../../lceda/workflow.ts'
import {reject,type Gate} from './fact.ts'
import {sameManufacturer} from './library-match.ts'
import {frozenIds} from './placed.ts'
import {singleEndedGuard} from './pcb-differential.ts'
import {stackGuard,verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import {readVerifiedSheets,sheetScope,type SheetBinding} from './sheet-readback.ts'
import type {SheetInput,SheetPlan} from './sheets.ts'

export type PcbTarget={input:SheetInput,plan:SheetPlan,binding:SheetBinding,pcbUuid:string,uniqueIds:Record<string,string>,stack?:StackSeed}
// Absolute PCB coordinates in mil. BBox includes rotation, pad w/h are the unrotated SDK dimensions.
export type PcbPad={id:string,number:string,net:string,x:number,y:number,w:number,h:number,rotation:number,
  layer:1|2|12,shape:'RECT'|'ELLIPSE'|'OVAL',plated:boolean,hole:number|null,round?:number}
export type PcbPart={ref:string,id:string,x:number,y:number,rotation:number,layer:1|2,footprintUuid:string,bbox:Box,pads:PcbPad[]}
export type PcbSnapshot={projectId:string,schematicUuid:string,pcbUuid:string,unit:'mil',layers:LayerEvidence,parts:PcbPart[]}
type Read=(code:string)=>Promise<unknown>
type IO={read:Read,record?:(name:string,data:unknown)=>void}

const text=(s:string)=>typeof s==='string'&&s.trim().length>0
const rightAngle=(a:number)=>Number.isFinite(a)&&a%90===0
const unique=(ids:string[])=>ids.every(text)&&new Set(ids).size===ids.length

/** Can also be used on transformed footprints before placement. */
export function auditPcbPart(part:PcbPart){
  const {bbox:{minX,minY,maxX,maxY},pads}=part
  assert(text(part.id)&&text(part.ref)&&text(part.footprintUuid)&&[1,2].includes(part.layer)&&rightAngle(part.rotation))
  assert([minX,minY,maxX,maxY,part.x,part.y].every(Number.isFinite)&&minX<maxX&&minY<maxY)
  assert(pads.length&&unique(pads.map(p=>p.number))&&unique([part.id,...pads.map(p=>p.id)]))
  const projected=pads.map(p=>{
    assert([p.x,p.y,p.w,p.h].every(Number.isFinite)&&p.w>0&&p.h>0&&rightAngle(p.rotation)&&typeof p.net==='string')
    assert(['RECT','ELLIPSE','OVAL'].includes(p.shape))
    if(p.round!==undefined)assert(p.shape==='RECT'&&Number.isFinite(p.round)&&p.round>=0&&p.round<=100)
    if(p.layer===12)assert(p.plated===true&&p.hole!==null&&Number.isFinite(p.hole)&&p.hole>0&&p.hole<Math.min(p.w,p.h))
    else assert(p.layer===part.layer&&p.plated===false&&p.hole===null)
    const [w,h]=p.rotation%180?[p.h,p.w]:[p.w,p.h]
    // SDK reports the centre and size to 0.1 mil, while the bounding box has higher precision.
    const tolerance=0.05+0.025+1e-8
    assert(p.x-w/2>=minX-tolerance&&p.x+w/2<=maxX+tolerance&&p.y-h/2>=minY-tolerance&&p.y+h/2<=maxY+tolerance)
    return {num:p.number,x:p.x,y:p.y,w,h}
  })
  assert.equal(auditPads(projected).verdict,'ok')
}

export function checkPcbStack({binding,pcbUuid,stack}:PcbTarget){
  if(stack===undefined)return
  assert(verifyStackSeed(stack).ok)
  assert.deepEqual(stack.target,{projectId:binding.projectId,schematicUuid:binding.schematicUuid,
    pageUuid:binding.pages[0].pageUuid,pcbUuid})
  assert.equal(binding.pcbUuid,pcbUuid)
  return stack
}

function scope(target:PcbTarget,singleEnded:boolean|'stack'=false){
  const {binding,pcbUuid}=target,seed=checkPcbStack(target)
  if(singleEnded)assert.equal(singleEnded==='stack',!!seed)
  const layers=seed?`const reading=${stackGuard(seed,true)};physical=reading.physical;return reading.evidence;`:
    `${TWO_LAYER_GUARD_JS}
    if(!layerEvidence.copperOrder||layerReadback.count!==2)return null;
    return layerEvidence;`
  return `${sheetScope(binding)}
  const pcb=${JSON.stringify(pcbUuid)},board=async()=>{
    await authorized();
    const all=await eda.dmt_Board.getAllBoardsInfo();
    if(all?.length!==1||all[0].pcb?.uuid!==pcb||all[0].schematic.uuid!==${JSON.stringify(binding.schematicUuid)}||!await sameProject())throw Error('board');
  };
  await board();await eda.dmt_EditorControl.openDocument(pcb);
  if(await eda.dmt_EditorControl.waitForDocumentReady(pcb,20000)!==true)return null;
  ${pageGuard({projectId:binding.projectId,pageUuid:pcbUuid})}
  ${seed?'let physical;':''}
  const layers=async()=>{${layers}};
  const check=async()=>{
    await board();await guard();
    const evidence=await layers();
    if(evidence?.layerCount!==${seed?seed.reopened.stack.count:2})throw Error('layers');
    ${singleEnded?singleEndedGuard:''}
    await guard();return evidence;
  };
  const layerEvidence=await check();
  const empty=async kinds=>{
    for(const kind of kinds){
      const items=await eda['pcb_Primitive'+kind].getAll();
      if(!Array.isArray(items)||items.length)throw Error('occupied');
    }
    await check();
  };
  const routes=['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region'];`}

type Component=Omit<PcbPart,'pads'> & {uid:string,deviceUuid:string|{uuid:string},libraryUuid:string,manufacturer:string,mpn:string,lcsc:string}
type RawPad=Omit<PcbPad,'w'|'h'|'shape'|'hole'|'plated'|'round'> & {parent?:string,pad:[PcbPad['shape'],number,number,number?],
  hole:['ROUND',number]|null,offsetX:number,offsetY:number,metal:boolean,padType:number}
type Observation={layers:LayerEvidence,components:Component[],pads:RawPad[]}
type Change={ref:string,number:string,id:string,from:string,net:string}

const observe=`
  const field=(o,k)=>typeof o['getState_'+k]==='function'?o['getState_'+k]():o[k[0].toLowerCase()+k.slice(1)];
  const pose=o=>({id:field(o,'PrimitiveId'),x:field(o,'X'),y:field(o,'Y'),layer:field(o,'Layer'),rotation:field(o,'Rotation')});
  const observe=async()=>{
    const components=[];
    for(const c of await eda.pcb_PrimitiveComponent.getAll()){
      const d=field(c,'Component'),f=field(c,'Footprint'),p=pose(c);
      if(!p.id||!d?.libraryUuid||d.libraryUuid!==f?.libraryUuid||field(c,'Supplier')!=='LCSC')throw Error('identity');
      const {minX,maxX,minY,maxY}=await eda.pcb_Primitive.getPrimitivesBBox([p.id]);
      components.push({...p,ref:field(c,'Designator'),uid:field(c,'UniqueId'),deviceUuid:d.uuid,libraryUuid:d.libraryUuid,
        footprintUuid:f.uuid,manufacturer:field(c,'Manufacturer'),mpn:field(c,'ManufacturerId'),lcsc:field(c,'SupplierId'),
        bbox:{minX,maxX,minY,maxY}});
    }
    const pads=(await eda.pcb_PrimitivePad.getAll()).map(p=>{
      const special=field(p,'SpecialPad');
      if(special!=null&&(!Array.isArray(special)||special.length))throw Error('special');
      return {...pose(p),parent:field(p,'ParentComponentPrimitiveId'),number:field(p,'PadNumber'),net:field(p,'Net'),
        pad:field(p,'Pad'),hole:field(p,'Hole'),metal:field(p,'Metallization'),padType:field(p,'PadType'),
        offsetX:field(p,'HoleOffsetX'),offsetY:field(p,'HoleOffsetY')};
    });
    const byId=(a,b)=>a.id.localeCompare(b.id);
    await check();return {layers:layerEvidence,components:components.sort(byId),pads:pads.sort(byId)};
  };`

function inspect(target:PcbTarget,raw:Observation,ids:Map<string,string>,nets:Map<string,string>){
  const {input,binding:{pages,projectId,schematicUuid},pcbUuid}=target
  const {components,pads,layers}=raw
  const seed=checkPcbStack(target)
  assert.deepEqual(layers,seed?analyzeLayers(seed.reopened.stack):{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null})
  assert(components.length===ids.size&&unique(components.map(c=>c.ref)))
  assert(unique([...components,...pads].map(c=>c.id)))
  const parts=components.map(({uid,deviceUuid,libraryUuid,manufacturer,mpn,lcsc,...c}):PcbPart=>{
    const d=input.design.library.get(c.ref)!
    const instance=pages.find(p=>p.instances?.[c.ref])?.instances?.[c.ref]?.instance
    const alias=instance??frozenIds(d)
    assert(uid===ids.get(c.ref)&&sameManufacturer(d.manufacturer,manufacturer)&&mpn===d.mpn&&lcsc===d.lcsc)
    assert(c.footprintUuid===alias.footprintUuid)
    // Project-local PCB links wrap the schematic device alias and use the project UUID as their library.
    if(typeof deviceUuid==='string')assert(deviceUuid===alias.deviceUuid&&libraryUuid===alias.libraryUuid)
    else assert(instance&&libraryUuid===projectId&&deviceUuid?.uuid===instance.deviceUuid)
    // Reopening can turn 270° into -90.00000000000001°. Reject actual non-orthogonal placements.
    const quarter=Math.round(c.rotation/90)
    assert(Number.isFinite(c.rotation)&&Math.abs(c.rotation-quarter*90)<=1e-9)
    return {...c,rotation:((quarter%4+4)%4)*90,pads:[]}
  })
  const changes:Change[]=[]
  for(const {parent,pad,hole,metal,offsetX,offsetY,padType,...p} of pads){
    const matches=parts.filter(c=>p.id.startsWith(c.id)),owner=matches[0]
    assert(matches.length===1&&(parent===undefined||owner.id===parent))
    assert(padType===0&&Array.isArray(pad)&&pad.length===(pad[0]==='RECT'?4:3))
    assert(hole===null||Array.isArray(hole)&&hole.length===2&&hole[0]==='ROUND'&&offsetX===0&&offsetY===0)
    const [shape,w,h,round]=pad
    owner.pads.push({...p,shape,w,h,...(shape==='RECT'?{round}:{}),plated:hole!==null&&metal,hole:hole?.[1]??null})
    const net=nets.get(owner.ref+'.'+p.number)
    assert(net!==undefined)
    if(p.net!==net)changes.push({ref:owner.ref,number:p.number,id:p.id,from:p.net,net})
  }
  for(const part of parts){
    auditPcbPart(part)
    const numbers=input.design.library.get(part.ref)!.pins.map(p=>p.number)
    assert.deepEqual(part.pads.map(p=>p.number).sort(),numbers.sort())
    part.pads.sort((a,b)=>a.number.localeCompare(b.number,'en',{numeric:true}))
  }
  parts.sort((a,b)=>a.ref.localeCompare(b.ref,'en',{numeric:true}))
  const snapshot:PcbSnapshot={projectId,schematicUuid,pcbUuid,unit:'mil',layers,parts}
  return {snapshot,changes}
}

type Source={nets:Map<string,string>,ids:Map<string,string>}

/** Only reads the bound source pages. A new session must obtain fresh evidence. */
export async function pcbSource(original:PcbTarget,read:Read):Promise<Gate<Source>>{
  let stage='/pcb/binding'
  try{
    const target=structuredClone(original),{input,plan,binding,pcbUuid}=target
    checkPcbStack(target)
    assert(text(pcbUuid)&&pcbUuid!==binding.schematicUuid&&!binding.pages.some(p=>p.pageUuid===pcbUuid))
    assert(binding.pcbUuid===undefined||binding.pcbUuid===pcbUuid)
    const sheets=await readVerifiedSheets(input,plan,binding,read)
    if(!sheets.ok)return sheets
    stage='/pcb/identities'
    assert.deepEqual(sheets.value.uniqueIds,target.uniqueIds)
    const nets=new Map(sheets.value.global.flatMap(n=>n.pins.map(pin=>[pin,n.name] as const)))
    for(const pin of input.design.compiled.wiring.unused)nets.set(pin,'')
    const ids=new Map(Object.entries(sheets.value.uniqueIds))
    return {ok:true,value:{nets,ids},warnings:[]}
  }catch{return reject('PCB_TRANSFER_UNVERIFIED',stage,'operator','无法核对工程原理图、器件唯一身份和逐脚网络')}
}

async function run(original:PcbTarget,{read,record}:IO,write:boolean):Promise<Gate<PcbSnapshot>>{
  let stage='/pcb/binding'
  try{
    const target=structuredClone(original),{binding,pcbUuid}=target
    if(write&&target.stack!==undefined)assert(record)
    const source=await pcbSource(target,read)
    if(!source.ok)return source
    const {ids,nets}=source.value
    const checkSource=async()=>assert.deepEqual(await pcbSource(target,read),source)
    const guard=scope(target),probe=guard+observe+(write?'await empty(routes);':'')+'return observe();'
    if(write){
      stage='/pcb/import'
      const {projectId,schematicUuid}=binding
      await record?.('intent-pcb-import',{projectId,schematicUuid,pcbUuid})
      if(record)await checkSource()
      const ok=await read(`${guard}
        await empty([...routes,'Component','Pad','String','Object','Image','Dimension','Attribute']);
        const ok=await eda.pcb_Document.importChanges(${JSON.stringify(schematicUuid)},true);
        await check();return ok===true;`)
      assert(ok===true)
      // An export may reassign source UIDs without changing the netlist or designators.
      stage='/pcb/source-after-import'
      await checkSource()
    }
    stage='/pcb/read'
    const raw=await read(probe) as Observation
    if(write)await record?.('pcb-imported',structuredClone(raw))
    const {snapshot,changes}=inspect(target,raw,ids,nets)
    if(!changes.length){
      if(write)await record?.('pcb-verified',structuredClone(snapshot))
      return {ok:true,value:snapshot,warnings:[]}
    }
    stage='/pcb/repair'
    assert(write&&record)
    await record('intent-pcb-repair',structuredClone({pcbUuid,changes}))
    await checkSource()
    // Refuse if any pad, footprint or board changed since recording the intended edits. Never replay a failed write.
    const ok=await read(`${guard}${observe}
      if(JSON.stringify(await observe())!==${JSON.stringify(JSON.stringify(raw))})return false;
      for(const {id,number,from,net} of ${JSON.stringify(changes)}){
        await empty(routes);
        const matches=(await eda.pcb_PrimitivePad.getAll()).filter(p=>field(p,'PrimitiveId')===id);
        if(matches.length!==1||field(matches[0],'PadNumber')!==number||field(matches[0],'Net')!==from)return false;
        await check();
        if(!await eda.pcb_PrimitivePad.modify(id,{net}))return false;
        await check();
      }
      return true;`)
    assert(ok===true)
    stage='/pcb/source-after-repair'
    await checkSource()
    stage='/pcb/recheck'
    const repaired=await read(probe) as Observation
    await record('pcb-repaired',structuredClone(repaired))
    const actual=inspect(target,repaired,ids,nets)
    assert.equal(actual.changes.length,0)
    for(const pad of raw.pads)pad.net=changes.find(c=>c.id===pad.id)?.net??pad.net
    assert.deepEqual(repaired,raw)
    await record('pcb-verified',structuredClone(actual.snapshot))
    return {ok:true,value:actual.snapshot,warnings:[]}
  }catch{return reject('PCB_TRANSFER_UNVERIFIED',stage,'operator','无法确认 PCB 身份、空板、封装几何或逐脚网络，禁止重放导入或修正')}
}

/** Session owner supplies a non-retrying SDK invoke. Saving and reopening are separate operations. */
export function transferPcb(target:PcbTarget,io:IO){return run(target,io,true)}
export function readPcb(target:PcbTarget,read:Read){return run(target,{read},false)}
export {scope as pcbScope,observe as pcbObservation,inspect as inspectPcb,type Observation as PcbObservation}
