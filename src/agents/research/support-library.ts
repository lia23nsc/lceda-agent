import {unitToMm} from '../../ir/units.ts'
import {auditPads,type FootprintPad} from '../../lceda/footprint-audit.ts'
import {exact,reject,type Gate} from './fact.ts'
import type {LibraryMatch} from './library-match.ts'

export type SupportSpec={kind:'header',pitchMm:number,count:number}|{kind:'bypass',nf:number,supplyV:number}|
  {kind:'resistor',ohm:number,tolerancePct:number,supplyV:number}
type Rating={source:'library',description:string} & (
  {kind:'header',pitchMm:number,count:number,ratedMa:number,ratedMv:number|null}|
  {kind:'resistor',ohm:number,tolerancePct:number,ratedMw:number,ratedMv:number|null}|
  {kind:'bypass',nf:number,ratedMv:number,tolerancePct:number,dielectric:string})
export type SupportMatch=LibraryMatch & {rating:Rating}

type Row={libraryUuid:string,deviceUuid:string,footprintUuid:string,symbolUuid:string,name:string,
  footprint:string,description:string,fields:Record<string,string>,supplierId:string}
type Pad=FootprintPad & {type:string,plated:boolean,holeType?:string,layerIds:number[]}
type Detail=Row & {manufacturer:string,mpn:string,supplier:string,pads:Pad[],pins:LibraryMatch['pins']}

// Nominal chip lengths in mm. This checks pad reach, not assembly tolerances.
const bodyLength=new Map([['0402',1],['0603',1.6],['0805',2],['1206',3.2]])

function queries(s:SupportSpec){
  if(s.kind==='header')return [`${s.pitchMm}-1*${s.count}`,`HDR-TH_${s.count}P-P${s.pitchMm}-V-M`]
  if(s.kind==='resistor'){
    const r=s.ohm>=1000?`${s.ohm/1000}k`:`${s.ohm}`
    return [`${r}Ω 0603`,`${r} 0603`,`${s.ohm}Ω`]
  }
  const keys=[`${s.nf}nF 0603`,`${s.nf/1000}uF 0603`]
  // Search by the generic three-digit capacitance marking only when exactly representable.
  const pf=s.nf*1000,exponent=Math.floor(Math.log10(pf))-1,digits=pf/10**exponent
  if(exponent>=0&&exponent<=9&&Number.isInteger(digits))keys.push(`X7R${digits}${exponent}`)
  return keys
}

// Keep the two read receipts small and avoid returning unrelated SDK properties or links.
const prelude=`
  const lib=await eda.lib_LibrariesList.getSystemLibraryUuid();
  if(!lib||lib==='project')return null;
  const fields=p=>Object.fromEntries(['Manufacturer','Manufacturer Part','Supplier','Supplier Part','Package',
    'Voltage Rating','Current Rating','Capacitance','Tolerance','Temperature Coefficient',
    'Resistance','Power','Power Rating'].filter(k=>p?.[k]).map(k=>[k,p[k]]));
  const row=(d,a)=>({libraryUuid:d.libraryUuid,deviceUuid:d.uuid,footprintUuid:a.footprintUuid,
    symbolUuid:a.symbolUuid,name:d.name,description:d.description||'',footprint:a.footprint?.name||a.footprintName});
  const linked=(a,k)=>a[k]?.uuid===a[k+'Uuid']&&a[k].libraryUuid===lib;
`
function search(spec:SupportSpec){return prelude+`
  const rows=[];
  for(const key of ${JSON.stringify(queries(spec))}){
    const hits=await eda.lib_Device.search(key,lib,undefined,undefined,16,1);
    for(const d of hits.slice(0,16)){
      if(d.libraryUuid!==lib||d.symbol&&!linked(d,'symbol')||d.footprint&&!linked(d,'footprint')||
        d.footprint?.name&&d.footprintName&&d.footprint.name!==d.footprintName)continue;
      rows.push({...row(d,d),supplierId:d.supplierId||d.otherProperty?.['Supplier Part'],fields:fields(d.otherProperty)});
    }
  }
  return {lib,rows};
`}
function detail(id:string){return prelude+`
  const d=await eda.lib_Device.get(${JSON.stringify(id)},lib),a=d?.association,p=d?.property;
  if(!p||!a||d.libraryUuid!==lib||!linked(a,'symbol')||!linked(a,'footprint'))return null;
  const f=await eda.lib_Footprint.getGeometry(a.footprintUuid,lib);
  const s=await eda.lib_Symbol.getGeometry(a.symbolUuid,lib);
  if(f?.uuid!==a.footprintUuid||s?.uuid!==a.symbolUuid)return null;
  return {...row(d,a),manufacturer:p.manufacturer,mpn:p.manufacturerId,supplier:p.supplier,
    supplierId:p.supplierId,fields:fields(p.otherProperty),
    pads:f.pads.map(x=>({num:x.padNumber,x:x.x,y:x.y,w:x.width,h:x.height,type:x.type,
      plated:x.plated,holeType:x.holeType,layerIds:x.layerIds})),
    pins:s.pins.map(x=>({number:x.pinNumber,name:x.pinName}))};
`}

function number(text:string,units:Record<string,number>){
  const m=/^(\d+(?:\.\d+)?)\s*(\S+)$/.exec(text)
  return m&&Object.hasOwn(units,m[2])?+m[1]*units[m[2]]:NaN
}
function rating(s:SupportSpec,h:Row,d?:Detail):Rating|undefined{
  const description=h.description
  const entries=[description,d?.description??''].flatMap(t=>t.split(/[;；]/).map(e=>e.trim().split(/[:：]/)))
  function field(key:string,other?:string,parse=(x:string)=>x){
    const values=entries.filter(([k])=>key.split('|').includes(k)).map(e=>e.length===2?e[1]:'conflict')
    if(other)for(const row of [h,d])for(const k of other.split('|'))if(row?.fields[k]!=null)values.push(row.fields[k])
    const unique=new Set(values.map(x=>parse(x.trim())))
    return unique.size>1?'conflict':unique.values().next().value??''
  }
  const voltage=field('额定电压','Voltage Rating',v=>String(number(v,{V:1000,mV:1}))),ratedMv=+voltage
  if(voltage&&!(Number.isFinite(ratedMv)&&ratedMv>0))return
  if(s.kind==='header'){
    const {count,pitchMm}=s
    const fp=/^HDR-TH_(\d+)P-P(\d+(?:\.\d+)?)-V-M(?:-\d+)?$/.exec(h.footprint)
    const ratedMa=+field('额定电流','Current Rating',v=>String(number(v,{A:1000,mA:1})))
    if(!fp||+fp[1]!==count||+fp[2]!==pitchMm||field('插针结构')!==`1x${count}P`||
      number(field('间距'),{mm:1})!==pitchMm||field('安装方式')!=='直插'||field('排数')!=='单排'||
      field('总PIN位数')!==`${count}P`||!Number.isFinite(ratedMa)||ratedMa<=0)return
    return {kind:'header',source:'library',description,count,pitchMm,ratedMa,ratedMv:voltage?ratedMv:null}
  }
  const tol=/^±(\d+(?:\.\d+)?)%$/.exec(field('精度','Tolerance'))
  if(!tol||!(+tol[1]>0)||!bodyLength.has(h.footprint.slice(1))||voltage&&ratedMv<s.supplyV*1000)return
  if(s.kind==='resistor'){
    const ohm=+field('阻值|电阻值','Resistance',v=>String(number(v,{'Ω':1,'kΩ':1000,'KΩ':1000,'MΩ':1e6})))
    const ratedMw=+field('功率|额定功率','Power|Power Rating',v=>{
      const m=/^1\/(\d+)\s*W$/.exec(v)
      return String(m?1000/+m[1]:number(v,{W:1000,mW:1}))
    })
    const tolerancePct=+tol[1]
    if(!h.footprint.startsWith('R')||ohm!==s.ohm||tolerancePct>s.tolerancePct||!Number.isFinite(ratedMw)||
      !(ratedMw>0)||ratedMw<1000*s.supplyV**2/(ohm*(1-tolerancePct/100)))return
    return {kind:'resistor',source:'library',description,ohm,tolerancePct,ratedMw,ratedMv:voltage?ratedMv:null}
  }
  const nf=+field('容值','Capacitance',v=>String(number(v,{pF:0.001,nF:1,uF:1000,μF:1000,µF:1000})))
  const dielectric=field('温度系数|材质(温度系数)','Temperature Coefficient')
  if(!h.footprint.startsWith('C')||nf!==s.nf||!voltage||!['X5R','X7R','C0G','NP0'].includes(dielectric)||+tol[1]>20)return
  return {kind:'bypass',source:'library',description,nf,ratedMv,tolerancePct:+tol[1],dielectric}
}

function identity(h:Row,d:Detail){
  if(!d||d.manufacturer?.trim()!==d.manufacturer||!d.manufacturer||d.mpn!==h.name||d.supplier!=='LCSC'||
    d.name!==h.name||d.libraryUuid!==h.libraryUuid||d.deviceUuid!==h.deviceUuid||d.symbolUuid!==h.symbolUuid||
    d.footprintUuid!==h.footprintUuid||d.supplierId!==h.supplierId||d.footprint&&d.footprint!==h.footprint)return false
  const expected:Record<string,string>={Manufacturer:d.manufacturer,'Manufacturer Part':d.mpn,Supplier:d.supplier,
    'Supplier Part':d.supplierId,Package:h.footprint}
  return [h,d].every(r=>Object.keys(expected).every(k=>r.fields[k]==null||r.fields[k]===expected[k]))
}

function geometry(s:SupportSpec,d:Detail,footprint:string){
  const count=s.kind==='header'?s.count:2
  const pads=[...d.pads].sort((a,b)=>+a.num- +b.num)
  const pins=[...d.pins].sort((a,b)=>+a.number- +b.number)
  if(pads.length!==count||pins.length!==count||pins.some((p,i)=>p.name!==p.number||p.number!==String(i+1))||
    pads.some((p,i)=>p.num!==String(i+1)||![p.x,p.y,p.w,p.h].every(Number.isFinite)||p.w<=0||p.h<=0||
      p.type!=='NORMAL')||auditPads(pads).verdict!=='ok')return
  const dx=pads[1].x-pads[0].x,dy=pads[1].y-pads[0].y
  const pitch=unitToMm(Math.hypot(dx,dy),'PCB')
  if(dx&&dy)return
  if(s.kind==='header'){
    if(Math.abs(pitch-s.pitchMm)>0.001||pads.some((p,i)=>
      p.plated!==true||!p.holeType||!(p.layerIds.includes(12)||p.layerIds.includes(1)&&p.layerIds.includes(2))||
      Math.abs(p.x-pads[0].x-i*dx)>0.04||Math.abs(p.y-pads[0].y-i*dy)>0.04))return
  }else if(pads.some(p=>p.holeType||p.layerIds.length!==1||p.layerIds[0]!==1||
    Math.abs(pitch-bodyLength.get(footprint.slice(1))!)>=unitToMm(dx?p.w:p.h,'PCB')))return
  return pins
}

export function validSupport(spec:SupportSpec){
  if(spec?.kind==='header')return exact(spec,'kind,pitchMm,count')&&Number.isFinite(spec.pitchMm)&&spec.pitchMm>0&&
    Number.isSafeInteger(spec.count)&&spec.count>=2&&spec.count<=40
  if(!Number.isFinite(spec?.supplyV)||spec.supplyV<=0)return false
  if(spec.kind==='resistor')return exact(spec,'kind,ohm,tolerancePct,supplyV')&&Number.isFinite(spec.ohm)&&spec.ohm>0&&
    Number.isFinite(spec.tolerancePct)&&spec.tolerancePct>0&&spec.tolerancePct<100
  return spec.kind==='bypass'&&exact(spec,'kind,nf,supplyV')&&Number.isFinite(spec.nf)&&spec.nf>0
}

/** A bounded read-only search for vertical single-row male headers, chip resistors or MLCCs. */
export async function findSupport(spec:SupportSpec,invokeRead:(code:string)=>Promise<unknown>,
  unmatched:'SOURCE_UNVERIFIED'|'PART_MISMATCH'='SOURCE_UNVERIFIED'):Promise<Gate<SupportMatch>>{
  const path='/library/support'
  if(!validSupport(spec))return reject('INPUT_INVALID',path,'research','需核对排针间距和针数，或供电电压及电容、电阻参数')
  const fail=(message:string)=>reject('SOURCE_UNVERIFIED',path,'research',message)
  try{
    const {lib,rows}=await invokeRead(search(spec)) as {lib:string,rows:Row[]}
    if(lib==='project')return reject('IDENTITY_MISMATCH',path,'research','系统库身份不符')
    if(!lib||!Array.isArray(rows)||rows.length>48)return fail('系统库身份或搜索回执无效')
    const candidates=rows.filter(h=>h.libraryUuid===lib&&/^C[1-9]\d+$/.test(h.supplierId)&&
      [h.name,h.libraryUuid,h.deviceUuid,h.symbolUuid,h.footprintUuid,h.footprint,h.description].every(v=>typeof v==='string'&&v.trim())&&
      !rows.some(r=>(r.name===h.name||r.supplierId===h.supplierId||r.deviceUuid===h.deviceUuid)&&JSON.stringify(r)!==JSON.stringify(h))&&
      rating(spec,h)).sort((a,b)=>Number(b.footprint.slice(1)==='0603')-Number(a.footprint.slice(1)==='0603')||a.supplierId.localeCompare(b.supplierId))
    const distinct=new Map(candidates.map(h=>[h.deviceUuid,h]))
    for(const h of [...distinct.values()].slice(0,4)){
      const d=await invokeRead(detail(h.deviceUuid)) as Detail
      if(!identity(h,d))continue
      const evidence=rating(spec,h,d),pins=geometry(spec,d,h.footprint)
      if(!evidence||!pins)continue
      const {manufacturer,mpn,libraryUuid,deviceUuid,symbolUuid,footprintUuid}=d
      return {ok:true,value:{manufacturer,mpn,libraryUuid,deviceUuid,symbolUuid,footprintUuid,lcsc:d.supplierId,
        package:h.footprint,pads:pins.length,pins,rating:evidence},warnings:evidence.ratedMv===null?
        [{code:'SOURCE_UNVERIFIED',level:'warn',path,remedy:'research',message:(spec.kind==='header'?'排针':'电阻')+'额定电压缺失，仍需核对耐压',evidenceIds:[deviceUuid]}]:[]}
    }
    return reject(unmatched,path,'research',distinct.size?'辅助器件身份、额定值或引脚几何未通过核对':spec.kind==='header'?
      '未找到针数、间距及额定电流可核实的单排直插公针':spec.kind==='resistor'?
      '未找到阻值、精度及功率可核实的贴片电阻':'未找到容量、介质、精度及耐压可核实的去耦电容')
  }catch{return fail('系统库只读查询失败或回执不完整')}
}
