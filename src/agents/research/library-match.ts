import {unitToMm} from '../../ir/units.ts'
import {auditPads,type FootprintPad} from '../../lceda/footprint-audit.ts'
import type {PinMap} from '../open-design.ts'
import {reject,type Gate} from './fact.ts'
import {matchesPackage,validQuery,type OfficialSource} from './sources.ts'

export type LibraryMatch={
  manufacturer:string,mpn:string,lcsc:string,package:string,libraryUuid:string,
  deviceUuid:string,symbolUuid:string,footprintUuid:string,pads:number,pins:PinMap['pins']
}

// Only the verified MPN crosses into the script. Never search by a proposed supplier code.
function readLibrary(mpn:string,smd:boolean){return `
  const key=${JSON.stringify(mpn)};
  const lib=await eda.lib_LibrariesList.getSystemLibraryUuid();
  if(!lib || lib==='project')return {error:'system'};
  const rows=await eda.lib_Device.search(key,lib,undefined,undefined,24,1);
  const hits=rows.filter(d=>d.name===key);
  if(rows.length>=24||hits.length!==1)return {error:'unique',matches:hits.length};
  const [hit]=hits;
  if(!hit.uuid||hit.libraryUuid!==lib)return {error:'device'};
  const device=await eda.lib_Device.get(hit.uuid,lib);
  if(device?.uuid!==hit.uuid||device.libraryUuid!==lib||device.name!==key)return {error:'detail'};
  const a=device.association;
  for(const field of ['footprint','symbol']){
    const id=a[field+'Uuid'];
    if(!id||a[field]?.uuid!==id||a[field].libraryUuid!==lib||
      hit[field+'Uuid']!==id||hit[field]&&(hit[field].uuid!==id||hit[field].libraryUuid!==lib))return {error:field};
  }
  const p=device.property, h=hit.otherProperty||{}, d=p.otherProperty||{};
  const f=await eda.lib_Footprint.getGeometry(a.footprintUuid,lib);
  const s=await eda.lib_Symbol.getGeometry(a.symbolUuid,lib);
  if(f?.uuid!==a.footprintUuid||s?.uuid!==a.symbolUuid)return {error:'geometry'};
  const present=(...items)=>items.filter(x=>x!=null&&x!=='');
  return {libraryUuid:lib,deviceUuid:hit.uuid,symbolUuid:s.uuid,footprintUuid:f.uuid,mpn:key,
    manufacturers:present(p.manufacturer,h.Manufacturer,d.Manufacturer),
    orders:present(p.manufacturerId,h['Manufacturer Part'],d['Manufacturer Part']),
    suppliers:present(p.supplier,h.Supplier,d.Supplier),
    codes:present(p.supplierId,hit.supplierId,h['Supplier Part'],d['Supplier Part']),
    packages:present(p.otherProperty?.Package,h.Package,hit.footprintName,hit.footprint?.name${smd?',a.footprint.name':''}),
    pads:f.pads.map(x=>({num:x.padNumber,x:x.x,y:x.y,w:x.width,h:x.height${smd?',bbox:x.bbox,type:x.type,hole:x.holeType,layerIds:x.layerIds':''}})),
    pins:s.pins.map(x=>({number:x.pinNumber,name:x.pinName}))};
`}

export function sameManufacturer(expected:string,actual:string){
  if(typeof actual!=='string'||!actual.trim())return false
  if(expected==='STMicroelectronics')return /^(?:ST|STMicroelectronics)(?:\(意法半导体\))?$/i.test(actual.trim())
  if(expected==='Sensirion')return /^Sensirion(?:\((?:瑞士)?盛思锐\))?$/i.test(actual.trim())
  return expected==='TI'?/^(?:TI|Texas Instruments|德州仪器)(?:\(德州仪器\))?$/i.test(actual.trim()):actual===expected
}

function numbered(ids:string[],count:number){
  return ids.length===count&&new Set(ids).size===count&&ids.every(id=>typeof id==='string'&&/^[1-9]\d*$/.test(id)&&Number(id)<=count)
}

// SDK coordinates are mil. Check every pitch interval, including across a missing middle pad.
function twoRowPitch(pads:FootprintPad[],pitch:number){
  for(const [across,along] of [['x','y'],['y','x']] as const){
    if(new Set(pads.map(p=>p[across])).size!==2)continue
    const sites=[...new Set(pads.map(p=>p[along]))].sort((a,b)=>a-b)
    if(sites.length>=2&&sites.length===Math.ceil(pads.length/2)&&sites.every((v,i)=>
      i===0||Math.abs(unitToMm(v-sites[i-1],'PCB')-pitch)<=0.001))return true
  }
  return false
}

function packageName(names:string[],order:OfficialSource['order'],pads:FootprintPad[]){
  const epAlias=names.find(name=>name.endsWith('-EP')&&matchesPackage(name,order))
  if(epAlias&&(pads.length===order.count||pads.length===order.count+1))return epAlias
  const detailed=[...new Set(names.filter(n=>n.includes('_')))]
  if(detailed.length>1)return
  if(detailed.length){
    const match=/^([^_]+)_L(\d+(?:\.\d+)?)-W(\d+(?:\.\d+)?)-P(\d+(?:\.\d+)?)(?:-LS(\d+(?:\.\d+)?))?(?:-[BT][LR])?(?:-EP|-[BT][LR])$/.exec(detailed[0])
    if(!match||!match.slice(2).filter(Boolean).every(x=>Number.isFinite(+x)&&+x>0))return
    const perimeterEp=detailed[0].endsWith('-EP')
    if(perimeterEp?pads.length!==order.count:!twoRowPitch(pads,+match[4]))return
    // The detailed system-footprint name is the geometry-bearing identity.
    // Other aliases such as supplier package descriptions may name a family
    // differently and must not veto an otherwise exact footprint match.
    names=[match[1]]
  }
  if(names.every(n=>matchesPackage(n,order)))return names[0]
}

type DeviceRead={device:Omit<LibraryMatch,'package'|'pads'>,packages:string[],pads:FootprintPad[]}
type Pad=FootprintPad & {bbox:{minX:number,maxX:number,minY:number,maxY:number},type:string,hole?:string,layerIds:number[]}

/** Shared read receipt. Caller must still check the package, geometry and complete pin table. */
export async function readLibraryPart({manufacturer,mpn}:OfficialSource['identity'],digest:string,
  invokeRead:(code:string)=>Promise<unknown>,smd=true):Promise<Gate<DeviceRead>>{
  const blocked=(code:string,message:string)=>reject(code,'/library','research',message,[digest])
  if(!mpn||/^C\d+$/i.test(mpn))return blocked('INPUT_INVALID','仅可使用已复核的完整原厂订货号')
  try{
    const r=await invokeRead(readLibrary(mpn,smd)) as {
      error?:string,libraryUuid:string,deviceUuid:string,symbolUuid:string,footprintUuid:string,mpn:string,
      manufacturers:string[],orders:string[],suppliers:string[],codes:string[],packages:string[],pads:Pad[],pins:PinMap['pins']
    }
    if(r.error==='unique')return blocked('SOURCE_CONFLICT','完整订货号未在单页系统库中唯一命中')
    const {libraryUuid,deviceUuid,symbolUuid,footprintUuid,pads,pins}=r
    if(r.error||r.mpn!==mpn||libraryUuid==='project'||![libraryUuid,deviceUuid,symbolUuid,footprintUuid].every(x=>typeof x==='string'&&x.trim()))
      return blocked('IDENTITY_MISMATCH','系统库器件、符号或封装身份不符')
    const [lcsc]=r.codes
    if(!r.manufacturers.length||r.manufacturers.some(x=>!sameManufacturer(manufacturer,x))||!r.orders.length||
      r.orders.some(x=>x!==mpn)||!r.suppliers.length||r.suppliers.some(x=>x!=='LCSC')||
      !/^C[1-9]\d+$/.test(lcsc)||r.codes.some(x=>x!==lcsc))
      return blocked('IDENTITY_MISMATCH','制造商、完整订货号或立创编号不一致')
    if(smd)for(const p of pads){
      const {minX,maxX,minY,maxY}=p.bbox
      if(p.type!=='NORMAL'||p.hole||p.layerIds.length!==1||p.layerIds[0]!==1||
        ![p.w,p.h,minX,maxX,minY,maxY].every(Number.isFinite)||p.w<=0||p.h<=0||
        Math.abs((minX+maxX)/2-p.x)>0.04||Math.abs((minY+maxY)/2-p.y)>0.04)
        return blocked('PIN_MISMATCH','表贴焊盘或旋转后边界不符')
      p.w=maxX-minX;p.h=maxY-minY
    }
    return {ok:true,warnings:[],value:{device:{manufacturer,mpn,lcsc,libraryUuid,deviceUuid,symbolUuid,footprintUuid,pins},packages:r.packages,pads}}
  }catch{return blocked('SOURCE_UNVERIFIED','系统库只读查询失败或回执不完整')}
}

/** Single-part, numerically numbered devices only. Pin function equivalence needs the datasheet. */
export async function matchLibrary(source:OfficialSource,invokeRead:(code:string)=>Promise<unknown>):Promise<Gate<LibraryMatch>>{
  const {identity,order,family}=source
  if('lcsc' in source||!validQuery({...identity,family})||/^C\d+$/i.test(identity.mpn)||
    !order?.count||!matchesPackage(identity.package,order))
    return reject('INPUT_INVALID','/library','research','需要完整原厂订货号、封装和已确认脚数')
  const blocked=(code:string,message:string)=>reject(code,'/library','research',message,[order.sha256])
  const r=await readLibraryPart(identity,order.sha256,invokeRead,false)
  if(!r.ok)return r
  try{
    const {device,pads,packages}=r.value,{pins}=device
    const pkg=packageName(packages,order,pads)
    if(!pkg)return blocked('PART_MISMATCH','系统库封装或焊盘间距与标注不符')
    const epNumber=String(order.count+1)
    const isEp=(p:FootprintPad)=>/^(EP|EXPOSED[ _-]?PAD)$/i.test(p.num)||p.num===epNumber
    const extraEp=pads.length===order.count+1&&/^(WSON|DFN|WQFN)/i.test(pkg)&&pads.some(isEp)
    const signalPads=extraEp?pads.filter(p=>!isEp(p)):pads
    const isEpPin=(p:PinMap['pins'][number])=>/^(EP|EXPOSED[ _-]?PAD|THERMAL[ _-]?PAD)$/i.test(p.name)||p.number===epNumber
    const signalPins=pins.length===order.count+1&&pins.some(isEpPin)?pins.filter(p=>!isEpPin(p)):pins
    if(!numbered(signalPads.map(p=>p.num),order.count)||!numbered(signalPins.map(p=>p.number),order.count)||
      signalPins.some(p=>typeof p.name!=='string'||!p.name.trim())||
      pads.some(p=>![p.x,p.y,p.w,p.h].every(Number.isFinite)||p.w<=0||p.h<=0)||auditPads(signalPads).verdict!=='ok')
      return blocked('PIN_MISMATCH','符号引脚、焊盘编号或几何未通过核对')
    return {ok:true,warnings:[],value:{...device,package:pkg,pads:signalPads.length,pins:signalPins}}
  }catch{return blocked('SOURCE_UNVERIFIED','系统库只读查询失败或回执不完整')}
}
