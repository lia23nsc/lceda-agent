import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {f103Knowledge as st} from '../f103.ts'
import {sensor,sensorUnused} from '../sht40.ts'
import {compileProposal,type Candidate} from './compile.ts'
import type {EvidenceV1} from './device.ts'
import {exact,reject,type Gate} from './fact.ts'
import type {PinAllocation} from './pin-resources.ts'
import type {VerifiedDesign} from './placed.ts'
import {controllerResources} from './resource-evidence.ts'
import {shtDigest} from './review.ts'
import {matchesSensor,type SystemMatch,type SystemSpec} from './system-library.ts'
import {checkSystemPower,type SystemPowerInput} from './system-power.ts'

type Levels={lowMv:number,highMv:number,maxMv:number}
/** Single external rail. The SWD port only senses the target voltage. */
export type SystemRequest={
  supply:Omit<SystemPowerInput['supply'],'ref'|'rail'>,controllerMa:number,
  mode:SystemPowerInput['mode'] & {swd:true,boot:'flash',busCapPf:number,i2c:'auto'|'I2C1'|'I2C2'},
  debug:{loadMa:number,rx:Levels,tx:Levels},pullupOhm:number,bootOhm:number,
  ports:{pitchMm:number,power:string[],debug:string[],reset:string[]}
}
type Documents={controller:Buffer,sensor:Buffer}
type Input={request:SystemRequest,documents:Documents,library:readonly SystemMatch[],requirePcb?:true}
type I2c=Exclude<SystemRequest['mode']['i2c'],'auto'>
type System={design:VerifiedDesign,modules:{id:string,refs:string[]}[],allocation:PinAllocation,evidence:EvidenceV1[],
  power:Extract<ReturnType<typeof checkSystemPower>,{ok:true}>['value']}
const positive=(v:number)=>Number.isFinite(v)&&v>0
const levels=(v:Levels)=>exact(v,'lowMv,highMv,maxMv')&&[v.lowMv,v.highMv,v.maxMv].every(Number.isFinite)&&
  v.lowMv>=0&&v.lowMv<v.highMv&&v.highMv<=v.maxMv
const order=(a:string[],required:string[])=>Array.isArray(a)&&a.length===required.length&&required.every(n=>a.includes(n))
const invalid=(path:string)=>reject('INPUT_INVALID',path,'user','请明确单电源、HSI、Flash 启动、调试电平、端口顺序和采集条件')
const bad=(path:string)=>reject('PART_MISMATCH',path,'research','核对本次查库的唯一身份、完整脚表和额定参数')

/** Preflight the high-level contract before opening a library session. */
export function systemSpecs(q:SystemRequest,docs:Documents,requirePcb?:true):Gate<SystemSpec[]>{
  if(requirePcb!==undefined&&requirePcb!==true)return invalid('/requirePcb')
  if(!exact(q,'supply,controllerMa,mode,debug,pullupOhm,bootOhm,ports'))return invalid('/request')
  const {ports,mode,debug,supply}=q
  if(!exact(ports,'pitchMm,power,debug,reset')||!positive(ports.pitchMm)||!order(ports.power,['VCC','GND'])||
    !order(ports.debug,['VCC','GND','SWDIO','SWCLK'])||!order(ports.reset,['NRST','GND']))return invalid('/request/ports')
  if(!exact(mode,'clock,boot,heater,swd,i2cHz,i2c,busCapPf')||mode.clock!=='HSI'||mode.boot!=='flash'||mode.heater!==false||
    mode.swd!==true||mode.i2cHz!==100000||!['auto','I2C1','I2C2'].includes(mode.i2c)||!positive(mode.busCapPf))return invalid('/request/mode')
  if(!exact(debug,'loadMa,rx,tx')||!Number.isFinite(debug.loadMa)||debug.loadMa<0||!levels(debug.rx)||!levels(debug.tx))return invalid('/request/debug')
  if(!exact(supply,'minMv,maxMv,limitMa')||![supply.minMv,supply.maxMv,supply.limitMa,q.controllerMa,q.pullupOhm,q.bootOhm].every(positive)||
    supply.minMv>supply.maxMv||supply.minMv<=2700||supply.maxMv>=3600)return invalid('/request/supply')
  const digest=(pdf:Buffer)=>Buffer.isBuffer(pdf)&&createHash('sha256').update(pdf).digest('hex')
  if(!exact(docs,'controller,sensor')||digest(docs.controller)!==st.sha256||digest(docs.sensor)!==shtDigest)
    return reject('SOURCE_UNVERIFIED','/documents','research','需核对主控与传感器的原厂资料和版本')
  const supplyV=supply.maxMv/1000
  const value:SystemSpec[]=[{kind:'controller',pdf:docs.controller},{kind:'sensor',pdf:docs.sensor,...(requirePcb?{requirePcb}:{})}]
  for(const count of new Set([ports.power.length,ports.debug.length,ports.reset.length]))value.push({kind:'header',count,pitchMm:ports.pitchMm})
  // DS5319 Figures 14 and 31, SHT4x Figure 1. Board quantities follow actual power pins below.
  for(const nf of new Set([10,100,1000,4700,sensor.bypassNF]))value.push({kind:'bypass',nf,supplyV})
  for(const ohm of new Set([q.pullupOhm,q.bootOhm]))value.push({kind:'resistor',ohm,tolerancePct:1,supplyV})
  return {ok:true,value,warnings:[]}
}

function identify(s:SystemSpec,device:SystemMatch){
  if(s.kind==='sensor')return matchesSensor(device,s.requirePcb)
  if(s.kind==='controller')return !('rating' in device)&&device.kind===s.kind&&device.sha256===st.sha256
  if(!('rating' in device))return false
  const r=device.rating
  if(r.source!=='library'||!r.description?.trim()||device.pads!==(s.kind==='header'?s.count:2)||
    device.pins.some(({number,name},i)=>number!==String(i+1)||name!==number))return false
  if(s.kind==='header')return r.kind==='header'&&r.count===s.count&&r.pitchMm===s.pitchMm
  if(s.kind==='resistor')return r.kind==='resistor'&&r.ohm===s.ohm&&positive(r.tolerancePct)&&r.tolerancePct<=s.tolerancePct
  return s.kind==='bypass'&&r.kind==='bypass'&&r.nf===s.nf&&positive(r.tolerancePct)&&r.tolerancePct<=20&&
    ['X5R','X7R','C0G','NP0'].includes(r.dielectric)
}

function build({request:q,documents,library}:Input,specs:SystemSpec[],proposedI2c?:I2c):Gate<System>{
  if(!Array.isArray(library)||!library.length||library.length>32)return bad('/library')
  const devices=new Map<string,SystemMatch>()
  for(const d of structuredClone<readonly SystemMatch[]>(library)){
    d.pins.sort((a,b)=>Number(a.number)-Number(b.number))
    const prev=devices.get(d.deviceUuid)
    if(d.libraryUuid!==library[0].libraryUuid||d.pads!==d.pins.length||prev&&!isDeepStrictEqual(prev,d)||
      !prev&&[...devices.values()].some(x=>x.lcsc===d.lcsc||x.manufacturer===d.manufacturer&&x.mpn===d.mpn))return bad('/library')
    devices.set(d.deviceUuid,d)
  }
  const selected=new Map<string,SystemMatch>()
  for(const s of specs){
    const matches=[...devices.values()].filter(d=>identify(s,d))
    const key=s.kind+('nf' in s?s.nf:'ohm' in s?s.ohm:'count' in s?s.count:'')
    if(matches.length!==1)return bad('/library/'+key)
    selected.set(key,matches[0])
  }
  const mcu=selected.get('controller')!,probe=selected.get('sensor')!,{ports,mode,debug}=q
  const identity=({manufacturer,mpn,package:pkg}:SystemMatch)=>({manufacturer,mpn,package:pkg})
  const {minMv,maxMv}=q.supply,rail={minMv,maxMv},header=(port:string[])=>selected.get('header'+port.length)!
  const sensorIo=shtDigest+'/io',swd='derived/swd',lock=proposedI2c?'derived/i2c':'user/i2c'
  const instance=proposedI2c??mode.i2c
  const rx={lowMv:Math.floor(0.3*minMv),highMv:Math.ceil(0.7*maxMv),maxMv}
  const controller=controllerResources({pdf:documents.controller,id:'K1',ref:'U1',rail,
    nets:{power:'VCC',ground:'GND',boot:'BOOT0',reset:'NRST'},
    actual:{identity:identity(mcu),pins:mcu.pins,evidenceIds:[mcu.deviceUuid]},requests:[
      {id:'DEBUG',kind:'SWD',evidenceIds:[swd],signals:{SWDIO:{net:'SWDIO',peer:{mode:'bidir',rx:debug.rx,tx:debug.tx}},
        SWCLK:{net:'SWCLK',peer:{mode:'out',tx:debug.tx}}}},
      {id:'SENSOR',kind:'I2C',evidenceIds:[sensorIo],pullup:rail,signals:{SCL:{net:'SCL',peer:{mode:'in',rx}},
        SDA:{net:'SDA',peer:{mode:'od',rx,volMv:400}}},lock:instance==='auto'?undefined:{instance,evidenceIds:[lock]}}
    ]},new Map([[mcu.deviceUuid,'library'],[swd,'derived'],[sensorIo,'manufacturer'],[lock,proposedI2c?'derived':'user']]))
  if(!controller.ok)return controller
  const {allocation}=controller.value,candidates=[allocation.candidate],parts=[allocation.part]
  const mapping=new Map<string,SystemMatch>([['U1',mcu]])
  const core='主控与去耦',sensing='温湿度采集',control='调试与复位',supply='外部供电'
  const groups=new Map<string,string[]>([[core,['U1']],[sensing,[]],[control,[]],[supply,[]]])
  function add(group:string,ref:string,d:SystemMatch,purpose:string,nets:string[]){
    const source='rating' in d?d.deviceUuid:d.sha256,id='K'+(parts.length+1)
    const pins=Object.fromEntries(d.pins.map((p,i)=>[p.number,nets[i]]))
    candidates.push({id,query:d.mpn,identity:identity(d),source,purpose,pins:d.pins.map(({number,name})=>({
      number,label:name,role:pins[number],policy:pins[number]==='NC'?'must-open':'connect',evidenceIds:[source]}))})
    mapping.set(ref,d);groups.get(group)!.push(ref);parts.push({ref,spec:id,pins})
  }
  const ep=sensorUnused({ref:'U2',pins:probe.pins})
  const sensorNets:Record<string,string>={VDD:'VCC',VSS:'GND',EP:'NC',SDA:'SDA',SCL:'SCL'}
  add(sensing,'U2',probe,'温湿度传感器',probe.pins.map(p=>sensorNets[p.name.toUpperCase()]))
  add(supply,'J1',header(ports.power),'外部供电输入',ports.power)
  add(control,'J2',header(ports.debug),'SWD 调试及目标电压参考',ports.debug)
  add(control,'J3',header(ports.reset),'复位短接',ports.reset)
  add(control,'R1',selected.get('resistor'+q.bootOhm)!,'Flash 启动下拉',['BOOT0','GND'])
  for(const [i,line] of ['SCL','SDA'].entries())add(sensing,'R'+(i+2),selected.get('resistor'+q.pullupOhm)!,line+' 上拉',[line,'VCC'])
  let c=0
  function capacitor(group:string,label:string,nf:number,net:string){
    add(group,'C'+(++c),selected.get('bypass'+nf)!,label+' '+nf+' nF',[net,'GND'])
  }
  for(const {label,number} of allocation.candidate.pins){
    const net=allocation.part.pins[number]
    if(/^VDD_\d+$/.test(label))capacitor(core,label+' 去耦',100,net)
    if(label==='VDD_3')capacitor(core,label+' 储能',4700,net)
    if(label==='VDDA')for(const nf of [1000,10])capacitor(core,label+' 旁路',nf,net)
    if(label==='NRST')capacitor(control,'NRST 复位',100,net)
  }
  capacitor(sensing,'U2 VDD 去耦',sensor.bypassNF,'VCC')
  const modules=[...groups].map(([id,refs])=>({id,refs}))
  const compiled=compileProposal({parts},{candidates,check(rows){
    for(const [i,order] of [ports.power,ports.debug,ports.reset].entries()){
      const ref='J'+(i+1),port=rows.find(p=>p.ref===ref)
      if(!port||order.some((n,i)=>port.pins[i+1]!==n))return bad('/parts/'+ref)
    }
    return {ok:true,value:allocation.assignments,warnings:[]}
  }})
  if(!compiled.ok)return compiled
  compiled.value.plan.title='温湿度采集与调试板'
  compiled.value.plan.modules=modules.map(m=>m.id)
  const design={compiled:compiled.value,library:mapping}
  const power=checkSystemPower({design,allocation,controllerPdf:documents.controller,sensorPdf:documents.sensor,
    supply:{ref:'J1',rail:'VCC',...q.supply},mode,budgetByRef:{U1:q.controllerMa,J2:debug.loadMa}})
  if(!power.ok)return power
  const meta={conditions:[],inputs:[],unit:null}
  const evidence:EvidenceV1[]=[...controller.value.evidence,...power.value.evidence,
    {...meta,id:sensorIo,kind:'manufacturer',field:'io',raw:'VIL 0.3 VDD, VIH 0.7 VDD, VOL ≤ 400 mV',
      documentId:shtDigest,page:9,locator:'Table 4',conditions:[probe.mpn,'VDD > 2 V','Rp > 390 Ω']},
    proposedI2c?{...meta,id:lock,kind:'derived',field:'i2c',raw:instance,ruleId:'MODEL_INSTANCE_VERIFIED',
      inputs:allocation.assignments.find(a=>a.kind==='I2C')!.evidenceIds.filter(id=>id!==lock)}:
      {...meta,id:lock,kind:'user',field:'i2c',raw:mode.i2c},
    {...meta,id:'user/debug',kind:'user',field:'debug',raw:JSON.stringify(debug)},
    {...meta,id:swd,kind:'derived',field:'SWD',raw:ports.debug.join(','),ruleId:'SWD_TARGET_REFERENCE',
      inputs:['user/debug',header(ports.debug).deviceUuid]}]
  const warnings=[...compiled.warnings,...power.warnings]
  if(ep.length)warnings.push({code:'PAD_REVIEW',level:'warn',path:'/parts/U2',remedy:'research',
    message:'EP 保持悬空，PCB 需复核中心焊盘及禁铜',evidenceIds:[shtDigest,probe.footprintUuid]})
  return {ok:true,value:{design,modules,allocation,power:power.value,evidence},warnings}
}

/** Only host-owned systemLibrary results may supply physical pins and ratings. */
export function compileSystem(input:Input,proposedI2c?:I2c):Gate<System>{
  if(!exact(input,input?.requirePcb===true?'request,documents,library,requirePcb':'request,documents,library'))return invalid('/input')
  const specs=systemSpecs(input.request,input.documents,input.requirePcb)
  if(!specs.ok)return specs
  if(proposedI2c!==undefined&&(input.request.mode.i2c!=='auto'||!['I2C1','I2C2'].includes(proposedI2c)))
    return invalid('/request/mode/i2c')
  try{return build(input,specs.value,proposedI2c)}catch{return bad('/library')}
}
