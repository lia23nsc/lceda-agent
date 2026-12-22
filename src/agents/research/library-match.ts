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
function readLibrary(mpn:string){return `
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
    packages:present(p.otherProperty?.Package,h.Package,hit.footprintName,hit.footprint?.name),
    pads:f.pads.map(x=>({num:x.padNumber,x:x.x,y:x.y,w:x.width,h:x.height})),
    pins:s.pins.map(x=>({number:x.pinNumber,name:x.pinName}))};
`}

function sameManufacturer(expected:string,actual:string){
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
  const detailed=[...new Set(names.filter(n=>n.includes('_')))]
  if(detailed.length>1)return
  if(detailed.length){
    const match=/^([^_]+)_L(\d+(?:\.\d+)?)-W(\d+(?:\.\d+)?)-P(\d+(?:\.\d+)?)-LS(\d+(?:\.\d+)?)-[BT][LR]$/.exec(detailed[0])
    if(!match||!match.slice(2).every(x=>Number.isFinite(+x)&&+x>0)||!twoRowPitch(pads,+match[4]))return
    names=[match[1],...names.filter(n=>n!==detailed[0])]
  }
  if(names.every(n=>matchesPackage(n,order)))return names[0]
}

/** Single-part, numerically numbered devices only. Pin function equivalence needs the datasheet. */
export async function matchLibrary(source:OfficialSource,invokeRead:(code:string)=>Promise<unknown>):Promise<Gate<LibraryMatch>>{
  const {identity,order,family}=source
  if('lcsc' in source||!validQuery({...identity,family})||/^C\d+$/i.test(identity.mpn)||
    !order?.count||!matchesPackage(identity.package,order))
    return reject('INPUT_INVALID','/library','research','需要完整原厂订货号、封装和已确认脚数')
  const blocked=(code:string,message:string)=>reject(code,'/library','research',message,[order.sha256])
  const {manufacturer,mpn}=identity
  try{
    const r=await invokeRead(readLibrary(mpn)) as {
      error?:string,libraryUuid:string,deviceUuid:string,symbolUuid:string,footprintUuid:string,mpn:string,
      manufacturers:string[],orders:string[],suppliers:string[],codes:string[],packages:string[],pads:FootprintPad[],pins:PinMap['pins']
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
    const pkg=packageName(r.packages,order,pads)
    if(!pkg)return blocked('PART_MISMATCH','系统库封装或焊盘间距与标注不符')
    if(!numbered(pads.map(p=>p.num),order.count)||!numbered(pins.map(p=>p.number),order.count)||
      pins.some(p=>typeof p.name!=='string'||!p.name.trim())||
      pads.some(p=>![p.x,p.y,p.w,p.h].every(Number.isFinite)||p.w<=0||p.h<=0)||auditPads(pads).verdict!=='ok')
      return blocked('PIN_MISMATCH','符号引脚、焊盘编号或几何未通过核对')
    return {ok:true,warnings:[],value:{manufacturer,mpn,lcsc,package:pkg,libraryUuid,deviceUuid,
      symbolUuid,footprintUuid,pads:pads.length,pins}}
  }catch{return blocked('SOURCE_UNVERIFIED','系统库只读查询失败或回执不完整')}
}
