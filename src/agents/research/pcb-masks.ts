import assert from 'node:assert/strict'
import {readSingleEnded} from './pcb-differential.ts'
import type {MaskEvidence} from './pcb-fabrication-copper.ts'
import {pieces,type Path} from './pcb-pour-geometry.ts'
import {pcbScope,type PcbPart,type PcbTarget} from './pcb-transfer.ts'

type Mask={topSolderMask:number,bottomSolderMask:number,topPasteMask:number,bottomPasteMask:number}
export type MaskSource={footprints:{uuid:string,src:string}[],pads:{id:string,mask:Mask}[]}
type Pin={num:string,centerX:number,centerY:number,layerId:number,padAngle:number,
  defaultPad:{width:number,height:number,padType:string},topSolderExpansion:number|null,topPasteExpansion:number|null,
  bottomSolderExpansion:number|null,bottomPasteExpansion:number|null}

// Use the footprint linked by the actual PCB instance, including project-local aliases.
export async function readMasks(target:PcbTarget,read:(code:string)=>Promise<unknown>){
  const code=`${pcbScope(target,target.stack?'stack':false)}
    const get=(p,k)=>typeof p['getState_'+k]==='function'?p['getState_'+k]():p[k[0].toLowerCase()+k.slice(1)];
    const seen=new Map(),footprints=[];
    for(const c of await eda.pcb_PrimitiveComponent.getAll()){
      const {uuid,libraryUuid}=get(c,'Footprint');
      if(!uuid||!libraryUuid||seen.has(uuid)&&seen.get(uuid)!==libraryUuid)throw Error('footprint');
      if(seen.has(uuid))continue;
      seen.set(uuid,libraryUuid);
      const src=await eda.lib_Footprint.getDocumentSource(uuid,libraryUuid);
      if(!src||src.length>2000000)throw Error('footprint');
      footprints.push({uuid,src});
    }
    const pads=(await eda.pcb_PrimitivePad.getAll()).map(p=>({id:get(p,'PrimitiveId'),mask:get(p,'SolderMaskAndPasteMaskExpansion')}));
    await check();return {footprints:footprints.sort((a,b)=>a.uuid.localeCompare(b.uuid)),pads:pads.sort((a,b)=>a.id.localeCompare(b.id))};`
  return await (target.stack?readSingleEnded(read,code):read(code)) as MaskSource
}

// 4.1 SDK mask fields are rounded to 0.1 mil. Exact explicit overrides come from the footprint.
function expansion(value:number|null,seen:number){
  assert(Number.isFinite(seen)&& (value===null||Number.isFinite(value)&&Math.abs(value-seen)<=0.05+1e-8))
  return value??seen
}
function footprint(src:string){
  const pins=new Map<string,Pin>(),fills:Path[]=[]
  let title:string|undefined
  assert(typeof src==='string'&&src.length<=2_000_000)
  for(const row of src.split(/\r?\n/)){
    if(!row)continue
    const div=row.indexOf('||');assert(div>0)
    const {type}=JSON.parse(row.slice(0,div)),b=JSON.parse(row.slice(div+2).replace(/\|$/,''))
    if(type==='META'){
      assert(title===undefined&&typeof b.title==='string'&&b.title.trim())
      title=b.title
    }else if(type==='PAD'){
      assert([1,12].includes(b.layerId)&&b.num&&!pins.has(b.num));pins.set(b.num,b)
    }else if([5,6,7,8].includes(b.layerId)){
      assert(type==='FILL'&&b.layerId===7&&b.fillStyle==='SOLID'&&b.width===0.2&&Array.isArray(b.path)&&b.path.length===1)
      const [path]=b.path
      assert(Array.isArray(path)&&path[2]==='L'&&path.length%2===1&&path.length>=9&&path.length<=1025&&
        path[0]===path.at(-2)&&path[1]===path.at(-1)&&path.every((c,i)=>i===2||Number.isFinite(c)))
      fills.push(path)
    }
  }
  assert(title)
  return {pins,fills,title}
}

export function measureFootprints(parts:PcbPart[],source:MaskSource){
  const models=new Map(source.footprints.map(f=>[f.uuid,footprint(f.src)])),seen=new Map(source.pads.map(p=>[p.id,p.mask]))
  assert(models.size===source.footprints.length&&seen.size===source.pads.length&&models.size===new Set(parts.map(p=>p.footprintUuid)).size)
  const evidence:MaskEvidence[]=[],titles=new Map<string,string>()
  for(const part of parts){
    const {pins,fills,title}=models.get(part.footprintUuid)!,q=part.rotation/90
    assert(!titles.has(part.ref));titles.set(part.ref,title)
    assert(pins.size===part.pads.length&&Number.isInteger(q)&&q>=0&&q<4)
    const place=(x:number,v:number)=>{
      const y=part.layer===2?-v:v
      return {x:part.x+[x,-y,-x,y][q],y:part.y+[y,x,-y,-x][q]}
    }
    const openings=fills.map(path=>{
      const [region]=pieces({id:part.id,fill:true,lineWidth:0,path:[path]},1e-6)
      const xy=path.filter((_,i)=>i!==2) as number[]
      return {region,polygon:Array.from({length:xy.length/2},(_,i)=>place(xy[2*i],xy[2*i+1]))}
    })
    for(const pad of part.pads){
      const p=pins.get(pad.number)!,mask=seen.get(pad.id)!,{width,height,padType}=p.defaultPad
      assert(seen.delete(pad.id)&&p.padAngle===0&&padType===pad.shape&&pad.layer===(p.layerId===12?12:part.layer))
      const {x,y}=place(p.centerX,p.centerY)
      assert([x-pad.x,y-pad.y,width-pad.w,height-pad.h].every(d=>Math.abs(d)<=0.05+1e-8))
      for(const layer of pad.layer===12?[1,2] as const:[pad.layer]){
        const bottom=p.layerId===12&&layer===2
        const solderMil=expansion(bottom?p.bottomSolderExpansion:p.topSolderExpansion,layer===1?mask.topSolderMask:mask.bottomSolderMask)
        const pasteMil=expansion(bottom?p.bottomPasteExpansion:p.topPasteExpansion,layer===1?mask.topPasteMask:mask.bottomPasteMask)
        const item:MaskEvidence={padId:pad.id,layer,solderMil,pasteMil}
        if(pasteMil<0){
          const at=openings.findIndex(o=>o.region.contains({x:p.centerX,y:p.centerY}))
          assert(!pad.plated&&at>=0);item.polygon=openings.splice(at,1)[0].polygon
        }
        evidence.push(item)
      }
    }
    assert(!openings.length)
  }
  assert(!seen.size)
  return {evidence,titles}
}

export function measureMasks(parts:PcbPart[],source:MaskSource){
  return measureFootprints(parts,source).evidence
}
