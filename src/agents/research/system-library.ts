import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {unitToMm} from '../../ir/units.ts'
import {auditPads,type FootprintPad} from '../../lceda/footprint-audit.ts'
import {f103Knowledge} from '../f103.ts'
import {sensor,sensorUnused} from '../sht40.ts'
import {exact,reject,type Gate,type Issue} from './fact.ts'
import {readLibraryPart,type LibraryMatch} from './library-match.ts'
import {readPartOnceMore,withLibrary,type LibrarySession} from './library-session.ts'
import {controllerIdentity,reviewedControllerPins} from './resource-evidence.ts'
import {shtDigest} from './review.ts'
import {findSupport,validSupport,type SupportMatch,type SupportSpec} from './support-library.ts'

// DS5319 Rev 20 table 5 and pp.99–101; SHT4x v7.3 figures 15/17 and pp.17,22.
const reviewed={
  controller:{identity:controllerIdentity,sha256:f103Knowledge.sha256,count:f103Knowledge.pinCount,
    label:/^LQFP-?48(?:_L7(?:\.0+)?-W7(?:\.0+)?-P0\.50*(?:-LS9(?:\.0+)?)?-[BT][LR])?$/i},
  sensor:{identity:{manufacturer:'Sensirion',mpn:sensor.model,package:'DFN'},sha256:shtDigest,count:Object.keys(sensor.labels).length,
    label:/^DFN(?:-?4)?(?:_L1\.50*-W1\.50*-P0\.80*-[BT][LR](?:-EP)?)?$/i}
}
type Kind=keyof typeof reviewed
type Part={kind:'controller',requirePcb?:never}|{kind:'sensor',requirePcb?:true}
export type SystemSpec=SupportSpec|(Part & {pdf:Buffer})
type Land={mpn:string,footprintUuid:string,pads:FootprintPad[]}
export type SystemMatch=SupportMatch|(LibraryMatch & {kind:Kind,sha256:string,land?:Land})

// SHT4x v7.3 Table 12, both fixed at 0x44. A library hint never substitutes for a live pad check.
export const sensorOrders=[
  {mpn:sensor.model,order:'3.000.353',accuracy:'base',fourPads:false},
  {mpn:'SHT41-AD1B-R2',order:'3.000.466',accuracy:'intermediate',fourPads:true}
] as const
export const selectSensor=(requirePcb?:true)=>sensorOrders.find(row=>!requirePcb||row.fourPads)!

// Check numbered locations against the nominal lead rows. The library may rotate the whole package.
function layout(kind:Kind,raw:FootprintPad[],count:number,requirePcb?:true){
  const pads=[...raw].sort((a,b)=>Number(a.num)-Number(b.num))
  if(pads.length!==count||pads.some((p,i)=>p.num!==String(i+1)||![p.x,p.y,p.w,p.h].every(Number.isFinite)||
    p.w<=0||p.h<=0)||auditPads(pads).verdict!=='ok')return false
  const mcu=kind==='controller',n=reviewed[kind].count,row=n/(mcu?4:2),pitch=mcu?0.5:0.8
  if(requirePcb&&count!==n)return false
  const center=(k:'x'|'y')=>pads.slice(0,n).reduce((v,p)=>v+p[k],0)/n
  const cx=center('x'),cy=center('y')
  return [0,1,2,3].some(rotation=>pads.every((p,i)=>{
    const x=unitToMm(p.x-cx,'PCB'),y=unitToMm(p.y-cy,'PCB')
    if(i===n)return Math.hypot(x,y)<=0.001
    const side=(rotation+Math.floor(i/row)*(mcu?1:2))%4
    const along=[-y,x,y,-x][side],across=[-x,-y,x,y][side]
    const width=unitToMm(side%2?p.h:p.w,'PCB')
    if(Math.abs(along-(i%row-(row-1)/2)*pitch)>0.001)return false
    if(requirePcb)return Math.abs(across-0.7)<=0.001&&Math.abs(width-0.5)<=0.001&&
      Math.abs(unitToMm(side%2?p.w:p.h,'PCB')-0.3)<=0.001
    return Math.abs(across-(mcu?4:0.45))<width/2
  }))
}

export const fourPadLand=(pads:FootprintPad[])=>layout('sensor',pads,4,true)

/** Recheck the retained library geometry before compiling. PCB copper under the package is checked separately. */
export function matchesSensor(d:SystemMatch,requirePcb?:true){
  if('rating' in d||d.kind!=='sensor'||d.sha256!==shtDigest||d.mpn!==selectSensor(requirePcb).mpn||
    d.manufacturer!==reviewed.sensor.identity.manufacturer||d.package!==reviewed.sensor.identity.package)return false
  return !requirePcb||!!d.land&&d.land.mpn===d.mpn&&d.land.footprintUuid===d.footprintUuid&&
    d.land.pads.length===d.pins.length&&fourPadLand(d.land.pads)
}

async function match({kind,requirePcb}:Part,read:(code:string)=>Promise<unknown>):Promise<Gate<SystemMatch>>{
  const {sha256,label}=reviewed[kind]
  const identity=kind==='controller'?reviewed.controller.identity:{...reviewed.sensor.identity,mpn:selectSensor(requirePcb).mpn}
  const r=await readLibraryPart(identity,sha256,read)
  if(!r.ok)return r
  const {device,packages,pads}=r.value,warnings:Issue[]=[]
  try{
    if(!packages.length||!packages.every(p=>typeof p==='string'&&(label.test(p)||
      requirePcb&&p==='DFN-4_L1.5-W1.5-'+identity.mpn))||
      new Set(packages.filter(p=>p.includes('_'))).size>1)
      return reject('PART_MISMATCH','/library','research','库封装与原厂封装不一致',[sha256])
    const pins=[...device.pins].sort((a,b)=>Number(a.number)-Number(b.number))
    if(kind==='controller'&&!reviewedControllerPins(pins)||!layout(kind,pads,pins.length,requirePcb))throw Error()
    if(kind==='sensor'){
      const ep=sensorUnused({ref:'sensor',pins}).length>0
      if(!ep&&packages.some(p=>/-EP$/i.test(p)))throw Error()
      if(ep)warnings.push({code:'PAD_REVIEW',path:'/library',level:'warn',remedy:'research',
        message:'EP 必须悬空，PCB 需按原厂图 17 复核中心焊盘、阻焊及下方禁铜',evidenceIds:[sha256,device.footprintUuid]})
    }
    const land=requirePcb?{mpn:device.mpn,footprintUuid:device.footprintUuid,pads:pads.map(({num,x,y,w,h})=>({num,x,y,w,h}))}:undefined
    return {ok:true,warnings,value:{...device,pins,kind,sha256,package:identity.package,pads:pads.length,...(land?{land}:{})}}
  }catch{return reject('PIN_MISMATCH','/library','research','库符号或焊盘与原厂脚表、编号及间距不符',[sha256])}
}

/** Resolve 1–32 requests before placement. A failed check or uncertain cleanup invalidates the batch. */
export async function systemLibrary(specs:readonly SystemSpec[],io?:LibrarySession):Promise<Gate<SystemMatch[]>>{
  const invalid=(path:string)=>reject('INPUT_INVALID',path,'research','需 1–32 项已确认器件参数或原厂资料')
  if(!Array.isArray(specs)||!specs.length||specs.length>32)return invalid('/library')
  const requests:(Part|SupportSpec)[]=[]
  for(const [i,s] of specs.entries()){
    const path='/library/'+i
    if(s?.kind==='controller'||s?.kind==='sensor'){
      const pcb=s.kind==='sensor'&&s.requirePcb===true
      if(!exact(s,pcb?'kind,pdf,requirePcb':'kind,pdf')||!Buffer.isBuffer(s.pdf))return invalid(path)
      if(createHash('sha256').update(s.pdf).digest('hex')!==reviewed[s.kind].sha256)
        return reject('SOURCE_UNVERIFIED',path,'research','原厂文档与已审核版本不一致')
      requests.push(pcb?{kind:'sensor',requirePcb:true}:{kind:s.kind})
    }else{
      if(!validSupport(s))return invalid(path)
      requests.push({...s})
    }
  }
  return withLibrary<SystemMatch[]>(async(_batch,_lookup,read)=>{
    const value:SystemMatch[]=[],warnings:Issue[]=[]
    const cache=new Map<string,Gate<SystemMatch>>()
    for(const [i,s] of requests.entries()){
      const path='/library/'+i,key=JSON.stringify(s,Object.keys(s).sort())
      const r=cache.get(key)??await readPartOnceMore<SystemMatch>(()=>
        s.kind==='controller'||s.kind==='sensor'?match(s,read):findSupport(s,read,'PART_MISMATCH'))
      if(!r.ok)return {ok:false,issues:r.issues.map(issue=>({...issue,path}))}
      const d=r.value
      if(value.some(prev=>prev.libraryUuid!==d.libraryUuid||
        (prev.deviceUuid===d.deviceUuid||prev.lcsc===d.lcsc||prev.mpn===d.mpn&&prev.manufacturer===d.manufacturer)&&
        !isDeepStrictEqual(prev,d)))return reject('IDENTITY_MISMATCH',path,'research','同批系统库身份或器件证据冲突')
      cache.set(key,r)
      value.push(structuredClone(d))
      warnings.push(...r.warnings.map(issue=>({...issue,path})))
    }
    return {ok:true,value,warnings}
  },io)
}
