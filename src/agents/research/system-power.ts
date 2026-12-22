import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {f103Knowledge as st} from '../f103.ts'
import {sensor,sensorUnused} from '../sht40.ts'
import {matchIdentity,type EvidenceV1} from './device.ts'
import {reject,type Datum,type EvidenceKind,type Gate,type Issue} from './fact.ts'
import type {PinAllocation} from './pin-resources.ts'
import {lockDesign,type VerifiedDesign} from './placed.ts'
import {checkPowerDesign,type PowerReview} from './power-design.ts'
import type {PowerBudget,PowerTree} from './power-tree.ts'
import {controllerIdentity,reviewedControllerPins} from './resource-evidence.ts'
import {shtDigest} from './review.ts'
import {sensorOrders,type SystemMatch} from './system-library.ts'

export type SystemPowerInput={
  design:VerifiedDesign,controllerPdf:Buffer,sensorPdf:Buffer,allocation:PinAllocation,
  supply:{ref:string,rail:string,minMv:number,maxMv:number,limitMa:number},
  mode:{clock:'HSI',heater:false,i2cHz:100000,swd:boolean,busCapPf?:number},
  budgetByRef?:Record<string,number>
}
type Result={budget:PowerBudget,evidence:EvidenceV1[],tree:PowerTree}
const digest=(pdf:Buffer)=>Buffer.isBuffer(pdf)&&createHash('sha256').update(pdf).digest('hex')
const bad=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','核对审核版本、实物型号、脚表及依据')
const wire=(path:string)=>reject('PIN_MISMATCH',path,'proposal','核对供电、信号、未用端和外围件的实际连接')
const need=(path:string)=>reject('NEED_INPUT',path,'user','请明确实验工作条件及对应位号的稳态电流上限')
const electrical=(path:string,message:string,ids:string[])=>reject('ELECTRICAL',path,'proposal',message,ids)
const d=<T>(value:T,id:string):Datum<T>=>({fact:{source:id.startsWith('user/')?'user':'rule',value},evidenceIds:[id]})

// Static operating conditions from two reviewed revisions.
function audit({design,controllerPdf,sensorPdf,allocation,supply,mode,budgetByRef={}}:SystemPowerInput):Gate<Result>{
  if(digest(controllerPdf)!==st.sha256)return bad('/controllerPdf')
  if(digest(sensorPdf)!==shtDigest)return bad('/sensorPdf')
  const {ref:input,rail,minMv,maxMv,limitMa}=supply,{busCapPf}=mode
  if(mode.clock!=='HSI'||mode.heater!==false||mode.i2cHz!==100000||mode.swd!==true||
    busCapPf!==undefined&&!(Number.isFinite(busCapPf)&&busCapPf>0))return need('/mode')
  if(![minMv,maxMv,limitMa].every(Number.isFinite)||minMv>maxMv||limitMa<=0)return need('/supply')
  const {compiled,library}=lockDesign(design),controller=allocation.part.ref
  const probe=[...library.values()].find(d=>'kind' in d&&d.kind==='sensor')
  const order=sensorOrders.find(row=>row.mpn===probe?.mpn)
  if(!order)return bad('/sensor')
  const index=new Map<string,EvidenceKind>(),evidence:EvidenceV1[]=[],warnings:Issue[]=[]
  function record(id:string,kind:EvidenceKind,field:string,raw:string,unit:string|null,details:Partial<EvidenceV1>={}){
    const entry={id,kind,field,raw,unit,conditions:[],inputs:[],...details}
    if(index.has(id)){
      if(!isDeepStrictEqual(evidence.find(e=>e.id===id),entry))throw Error()
    }else{evidence.push(entry);index.set(id,kind)}
    return id
  }
  function spec(documentId:string,field:string,page:number,locator:string,raw:string){
    const conditions=documentId===st.sha256?[st.revision,controllerIdentity.package]:['SHT4x v7.3',order!.mpn]
    return record(documentId+'/'+field,'manufacturer',field,raw,null,{documentId,page,locator,conditions})
  }
  const user=(field:string,value:number,unit:string)=>d(value,record('user/'+field,'user',field,String(value),unit))
  const warn=(path:string,message:string,...evidenceIds:string[])=>warnings.push({path,message,evidenceIds,
    level:'warn',code:'SOURCE_UNVERIFIED',remedy:'research'})
  const voltage=spec(st.sha256,'power/range',38,'Table 9','VDD 2000–3600 mV, VBAT 1800–3600 mV')
  const absolute=spec(st.sha256,'power/absolute',37,'Table 7','IVDD and IVSS absolute maximum 150 mA each')
  const bypass=spec(st.sha256,'power/caps',36,'Figure 14','100 nF per VDD, 4700 nF at VDD3, VDDA 1000 + 10 nF')
  const resetCap=spec(st.sha256,'power/reset',67,'Figure 31','NRST to GND 100 nF')
  const bootLevel=spec(st.sha256,'power/boot',61,'Table 36','Production-tested VIL and VIH ratios exclude BOOT0')
  const hsi=spec(st.sha256,'power/hsi',47,'Table 17','HSI 8 MHz, all peripherals, typical only')
  const sink=spec(st.sha256,'power/sink',64,'Table 37','2700 < VDD < 3600 mV, CMOS 8 mA, VOL ≤ 400 mV')
  const timing=spec(st.sha256,'power/i2c',68,'Table 41','Standard mode 1000 ns, 400 pF, PCLK1 ≥ 2 MHz')
  spec(shtDigest,'order',22,'Table 12',`${order.mpn} ${order.order}, ${order.accuracy} accuracy, 0x44`)
  spec(shtDigest,'accuracy/rh',4,'Table 1','RH typ. ±1.8 %RH')
  spec(shtDigest,'accuracy/t',6,'Table 2','T typ. ±0.2 °C')
  if(order.fourPads)spec(shtDigest,'land',16,'Figure 17','Four 0.5 × 0.3 mm pads on 1.4 × 0.8 mm centers, no other copper underneath')
  const sht=spec(shtDigest,'power/range',9,'Table 4','1080–3600 mV, heater off measurement ≤ 0.5 mA, idle ≤ 1 µA at 25 °C / 3.4 µA at 125 °C, VOL ≤ 400 mV at VDD > 2 V, Rp > 390 Ω')
  const decouple=spec(shtDigest,'power/caps',3,'Figure 1','VDD to VSS 100 nF')
  if(minMv<=2700||maxMv>=3600)return electrical('/supply','同源供电不满足输出电平工作条件',[sink])
  const tree:PowerTree={ambientC:{fact:{source:'unknown',value:null},evidenceIds:[]},pins:{},sources:[],regulators:[],loads:[],caps:[]}
  const reviewed:PowerReview[]=[],usedBudgets=new Set<string>()
  const mcu=compiled.mapping.get(controller),plan=compiled.parts.find(p=>p.ref===controller)
  if(!mcu||!isDeepStrictEqual(plan,allocation.part)||!isDeepStrictEqual(mcu,allocation.candidate)||
    !matchIdentity(mcu.identity,controllerIdentity))return bad('/allocation')
  const netOf=(label:string)=>plan!.pins[mcu.pins.find(p=>p.label===label)!.number]
  const line=(kind:'I2C'|'SWD',name:string)=>{
    const a=allocation.assignments.find(x=>x.kind===kind),pin=a?.pins[name]
    return pin&&a?.evidenceIds.includes(st.sha256+'/'+a.instance+'/'+name)?plan!.pins[pin]:''
  }
  const reset=netOf('NRST'),boot=netOf('BOOT0'),dio=line('SWD','SWDIO'),clk=line('SWD','SWCLK')
  const sda=line('I2C','SDA'),scl=line('I2C','SCL'),nets=[rail,'GND',reset,boot,dio,clk,sda,scl]
  if(allocation.assignments.length!==2||nets.some(n=>!n||n==='NC')||new Set(nets).size!==nets.length)return wire('/allocation')
  const pulls=new Map<string,{min:number,max:number}[]>()
  let sensorFound=false,resetFound=false,debugFound=false
  for(const {ref,pins} of compiled.parts){
    const device=library.get(ref) as SystemMatch,candidate=compiled.mapping.get(ref)!,{deviceUuid}=device
    const source='rating' in device?deviceUuid:device.sha256,bind={source,deviceUuid},path='/parts/'+ref
    const numbers=(net:string)=>Object.keys(pins).filter(pin=>pins[pin]===net)
    const power=numbers(rail),ground=numbers('GND')
    const terminals=()=>{
      for(const pin of [...power,...ground])tree.pins[ref+'.'+pin]=pins[pin]
      return {ref,rail,pin:d(power,source),groundPin:d(ground,source)}
    }
    const declared=Object.hasOwn(budgetByRef,ref),ma=budgetByRef[ref]
    const load=()=>{usedBudgets.add(ref);return user('budget/'+ref,ma,'mA')}
    if(candidate.source!==source||!source||source.startsWith('user/'))return bad(path)
    if(!('rating' in device)){
      const main=controller===ref
      if(device.kind!==(main?'controller':'sensor')||source!==(main?st.sha256:shtDigest))return bad(path)
      record(source,'manufacturer','pins',device.mpn,null,{documentId:source,page:main?28:17,
        locator:main?'Table 5 pp.28–33':'Figure 18',conditions:[main?st.revision:'SHT4x v7.3',device.package]})
      for(const p of candidate.pins){
        if(p.evidenceIds.some(id=>id!==source&&id!==source+'/pins/'+p.number))return bad(path+'/'+p.number)
        for(const id of p.evidenceIds)if(id!==source)index.set(id,'manufacturer')
        if(/^VDD|^VBAT$/i.test(p.label)&&pins[p.number]!==rail||/^VSS/i.test(p.label)&&pins[p.number]!=='GND')return wire(path+'/'+p.number)
      }
      if(main){
        if(!reviewedControllerPins(device.pins))return bad(path)
        if(!declared||!Number.isFinite(ma)||ma<=0)return need('/budgetByRef/'+ref)
        const count=device.pins.filter(p=>/^VDD_\d+$/.test(p.name)).length
        const row={...terminals(),loadMa:load(),minMv:d(2000,voltage),maxMv:d(3600,voltage),count:d(count,bypass),
          bypassNf:d(100,bypass),parallel:[4700,1000,10].map(nf=>({count:d(1,bypass),bypassNf:d(nf,bypass)}))}
        tree.loads.push(row);reviewed.push({...bind,group:'loads',row})
        warn(path,'HSI 仅有典型值，须实测稳态上限和上电瞬态。PCB 需复核 VDD3 和 VDDA 去耦位置',hsi,bypass,...row.loadMa.evidenceIds)
      }else{
        if(!matchIdentity(candidate.identity,{manufacturer:'Sensirion',mpn:order.mpn,package:'DFN'}))return bad(path)
        const ep=sensorUnused({ref,pins:device.pins})
        if(ep.some(k=>!compiled.wiring.unused.includes(k))||device.pins.some(p=>{
          const name=p.name.toUpperCase()
          return name==='SDA'&&pins[p.number]!==sda||name==='SCL'&&pins[p.number]!==scl
        }))return wire(path)
        if(sensorFound)return electrical(path,'同总线已存在相同固定地址器件',[source])
        sensorFound=true
        if(declared&&(!Number.isFinite(ma)||ma<0.5))return electrical(path,'预算低于关闭加热时的测量电流上限',[sht])
        const row={...terminals(),loadMa:declared?load():d(0.5,sht),minMv:d(sensor.minV*1000,sht),maxMv:d(sensor.maxV*1000,sht),
          count:d(1,decouple),bypassNf:d(sensor.bypassNF,decouple)}
        tree.loads.push(row);reviewed.push({...bind,group:'loads',row})
        warn(path,'传感器上电电流仅有典型值，须验证瞬态和供电变化率',sht)
      }
      continue
    }
    const rating=device.rating
    if(candidate.pins.some(p=>p.evidenceIds.some(id=>id!==source)))return bad(path)
    record(source,'library','rating',JSON.stringify(rating),null,{conditions:[device.mpn,device.package]})
    if(rating.kind==='header'){
      if(ref===input){
        if(!power.length||!ground.length||power.length+ground.length!==device.pads)return wire(path)
        const row={...terminals(),minMv:user('minMv',minMv,'mV'),maxMv:user('maxMv',maxMv,'mV'),limitMa:user('limitMa',limitMa,'mA')}
        tree.sources.push(row);reviewed.push({...bind,group:'sources',row})
      }else{
        const debug=numbers(dio).length||numbers(clk).length
        if(debug&&(!numbers(dio).length||!numbers(clk).length||!power.length)||
          Object.values(pins).some(n=>![rail,'GND',dio,clk,reset].includes(n)))return wire(path)
        if(debug)debugFound=true
        if(power.length&&(!declared||!Number.isFinite(ma)||ma<0))return need('/budgetByRef/'+ref)
        reviewed.push({...bind,group:'ports',row:{ref,rail,pin:power,groundPin:ground,loadMa:declared?load():d(0,source)}})
      }
    }else if(rating.kind==='bypass'){
      const nf=d(rating.nf,source),ratedMv=d(rating.ratedMv,source)
      if(!power.length){
        if(!numbers(reset).length||!ground.length||rating.nf!==100||resetFound)return wire(path)
        resetFound=true
        reviewed.push({...bind,group:'signalCaps',row:{ref,rail,nf,ratedMv,signal:reset,signalPin:numbers(reset)[0],groundPin:ground[0]}})
      }else{
        const row={...terminals(),nf,ratedMv}
        tree.caps.push(row);reviewed.push({...bind,group:'caps',row})
      }
    }else if(rating.kind==='resistor'){
      const signal=Object.values(pins).find(n=>[sda,scl,boot].includes(n))
      if(!signal)return wire(path)
      const up=signal!==boot,{ohm,tolerancePct,ratedMw}=rating
      if(!up)warn(path,'普通 I/O 量产门限不适用于 BOOT0，须实测上电和复位时的启动电平',bootLevel,source)
      const row={ref,rail,pin:(up?power:ground)[0],signalPin:numbers(signal)[0],signal,ohm:d(ohm,source),
        tolerancePct:d(tolerancePct,source),ratedMw:d(ratedMw,source)}
      reviewed.push({...bind,group:'pulls',row:{...row,tie:up?'up':'down'}})
      const range={min:ohm*(1-tolerancePct/100),max:ohm*(1+tolerancePct/100)}
      pulls.set(signal,[...pulls.get(signal)??[],range])
    }else return bad(path)
  }
  if(!tree.sources.length||!sensorFound||!debugFound||!pulls.has(boot))return wire('/system')
  if(!resetFound)return electrical('/reset','缺少独立的 NRST 对地 100 nF 电容',[resetCap])
  if(Object.keys(budgetByRef).some(ref=>!usedBudgets.has(ref)))return need('/budgetByRef')
  const result=checkPowerDesign({design,tree,index,reviewed})
  if(!result.ok)return result
  if(busCapPf===undefined)warn('/mode/busCapPf','缺少总线负载上限，未验证上升时间',timing)
  else user('busCapPf',busCapPf,'pF')
  let returnMa=budgetByRef[controller]
  for(const signal of [sda,scl]){
    const list=pulls.get(signal)
    if(!list)return wire('/pulls/'+signal)
    const parallel=(key:'min'|'max')=>1/list.reduce((v,r)=>v+1/r[key],0)
    const min=parallel('min')
    returnMa+=maxMv/min
    if(min<=390||(maxMv-400)/min>8)
      return electrical('/pulls/'+signal,'并联上拉不满足输出低电平或灌电流条件',[sht,sink])
    if(busCapPf!==undefined&&(busCapPf>400||0.8473*parallel('max')*busCapPf/1000>1000))
      return electrical('/pulls/'+signal,'总线负载或上升时间超限',[sht,timing,'user/busCapPf'])
  }
  if(returnMa>=150)return electrical('/budgetByRef/'+controller,'主控加两线上拉的回流预算已达到绝对最大值',[absolute,'user/budget/'+controller])
  return {ok:true,value:{tree,evidence,budget:result.value},warnings:[...result.warnings,...warnings]}
}

/** Static, single-rail HSI/SWD acquisition. Does not certify startup, layout or firmware timing. */
export function checkSystemPower(input:SystemPowerInput):Gate<Result>{
  try{return audit(input)}catch{return bad('/system')}
}
