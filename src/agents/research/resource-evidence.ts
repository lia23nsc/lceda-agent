import {createHash} from 'node:crypto'
import {f103Knowledge as doc} from '../f103.ts'
import {matchIdentity,type EvidenceV1,type PinV1} from './device.ts'
import {exact,reject,type EvidenceIndex,type Gate} from './fact.ts'
import {allocatePins,type PinAllocation,type PinResources} from './pin-resources.ts'

export type ControllerInput=Pick<PinResources,'ref'|'actual'|'requests'> & {
  pdf:Buffer,id:string,rail:{minMv:number,maxMv:number},nets:{power:string,ground:string,boot:string,reset:string}
}
type Controller={resources:PinResources,allocation:PinAllocation,index:EvidenceIndex,evidence:EvidenceV1[]}
type Route=PinResources['routes'][number]
const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')

// Reviewed projection of DS5319 Rev 20 table 5. Hash JSON [page, LQFP48 number, pin name]
// rows in numeric order, stripping table footnotes. Only the two aliases in note 7 are equivalent.
const tableHash='0b4fcb660bc6a797dab5840e668878d958a41f46ea1afb81308fb93c2ac0be47'
const pages=[9,10,9,8,8,4].flatMap((count,i)=>Array<number>(count).fill(28+i))
const official=(name:string)=>name==='PD0-OSC_IN'?'OSC_IN':name==='PD1-OSC_OUT'?'OSC_OUT':name
export const controllerIdentity={manufacturer:'STMicroelectronics',mpn:doc.model,package:'LQFP48'} as const
const identity=controllerIdentity

export function reviewedControllerPins(pins:ControllerInput['actual']['pins']){
  const sorted=[...pins].sort((a,b)=>Number(a.number)-Number(b.number))
  if(sorted.length===doc.pinCount&&sha(JSON.stringify(sorted.map(({number,name},i)=>[pages[i],number,official(name)])))===tableHash)
    return sorted
}

// Reviewed default functions by label, independent of physical numbers, pin order and user net names.
const swd={SWDIO:'PA13',SWCLK:'PA14'}
const groups:[Route['kind'],string,Record<string,string>][]=[
  ['SWD','SWD',swd],
  ['I2C','I2C1',{SCL:'PB6',SDA:'PB7'}],
  ['I2C','I2C2',{SCL:'PB10',SDA:'PB11'}],
  ['UART','USART1',{TX:'PA9',RX:'PA10'}],
  ['ADC','ADC1_IN0',{IN:'PA0-WKUP'}]
]
function fixedRole(label:string){
  if(/^VDD|^VBAT$/.test(label))return 'power'
  if(/^VSS/.test(label))return 'ground'
  if(label==='NRST')return 'reset'
  if(label==='BOOT0')return 'boot'
}

function bind(input:ControllerInput,known:EvidenceIndex):Gate<Controller>{
  const {pdf,ref,id,actual,requests,nets,rail}=input
  const invalid=()=>reject('INPUT_INVALID','/controller','research','需提供完整的主控条件和接口需求')
  if(!exact(input,'pdf,ref,id,actual,requests,nets,rail')||!exact(nets,'power,ground,boot,reset')||
    !exact(rail,'minMv,maxMv')||!Array.isArray(requests)||!Array.isArray(actual.pins))return invalid()
  if(!matchIdentity(identity,actual.identity))return reject('IDENTITY_MISMATCH','/actual/identity','research','型号、厂商或封装与已审核资料不符')
  const sorted=reviewedControllerPins(actual.pins)
  if(!sorted)return reject('PIN_MISMATCH','/actual/pins','research','实际脚表与原厂封装列不符')
  if(!Buffer.isBuffer(pdf)||sha(pdf)!==doc.sha256)return reject('SOURCE_UNVERIFIED','/pdf','research','请核对 '+doc.revision+' 原厂文档摘要')
  const {minMv,maxMv}=rail
  if(![minMv,maxMv].every(Number.isFinite)||minMv<=2700||maxMv>=3600||maxMv<minMv||
    requests.some(q=>q.kind==='I2C'&&(q.pullup?.minMv!==minMv||q.pullup?.maxMv!==maxMv)))
    return reject('ELECTRICAL','/rail','research','限同源供电及上拉，须满足表 37 的 CMOS 输出条件')
  const index=new Map(known),evidence:EvidenceV1[]=[],source=doc.sha256
  for(const [i,q] of requests.entries()){
    if([...q.evidenceIds,...(q.lock?.evidenceIds??[])].some(id=>!known.has(id)||id.startsWith(source+'/')))
      return reject('SOURCE_UNVERIFIED','/requests/'+i,'research','请提供独立的外设接口和锁脚证据')
  }
  function record(field:string,page:number,locator:string,raw:string){
    const key=source+'/'+field
    if(index.has(key)&&index.get(key)!=='manufacturer')throw Error()
    evidence.push({id:key,kind:'manufacturer',field,page,locator,raw,unit:null,documentId:source,
      conditions:[doc.revision,identity.package],inputs:[]})
    index.set(key,'manufacturer')
    return key
  }
  const fixed:PinResources['fixed']=[],byLabel=new Map<string,PinV1>()
  const pins=sorted.map(({number,name},i):PinV1=>{
    const label=official(name),binding=fixedRole(label)
    const evidenceIds=[record('pins/'+number,pages[i],'Table 5 LQFP48 #'+number,label)]
    if(binding)fixed.push({pin:number,net:nets[binding],evidenceIds})
    const debug=Object.values(swd).includes(label)
    const role=binding??(debug?'debug':label.includes('OSC')?'clock':label==='PB2'?'boot':'io')
    const pin:PinV1={number,label:name,role,policy:binding||debug?'connect':'allowed-open',evidenceIds}
    byLabel.set(label,pin)
    return pin
  })
  const rx={lowMv:Math.floor(0.32*(minMv-2000)+750),highMv:Math.ceil(0.42*(maxMv-2000)+1000),maxMv}
  const tx={lowMv:400,highMv:minMv-400,maxMv}
  const voltage=record('supply',38,'Table 9','VDD 2–3.6 V')
  const digital=[record('rx',61,'Table 36, IO FT','VIL 0.32*(VDD-2)+0.75 V, VIH 0.42*(VDD-2)+1 V'),
    record('tx',64,'Table 37, CMOS','2.7 V < VDD < 3.6 V, 8 mA, VOL 0.4 V, VOH VDD-0.4 V')]
  const adc=record('analog',74,'Table 47','VDDA 2.4–3.6 V, VAIN 0 to VREF+ (VDDA)')
  const io:Record<string,Route['signals'][string]['io']>={SWDIO:{mode:'bidir',rx,tx},SWCLK:{mode:'in',rx},
    SCL:{mode:'od',rx,volMv:tx.lowMv},SDA:{mode:'od',rx,volMv:tx.lowMv},TX:{mode:'out',tx},RX:{mode:'in',rx},
    IN:{mode:'analog-in',minMv:0,maxMv:minMv}}
  const routes=groups.map(([kind,instance,labels]):Route=>{
    const signals:Route['signals']={},evidenceIds=[voltage,...(kind==='ADC'?[adc]:digital)]
    for(const [key,label] of Object.entries(labels)){
      const {number,evidenceIds:ids}=byLabel.get(label)!
      signals[key]={pin:number,io:io[key]}
      evidenceIds.push(...ids,record(instance+'/'+key,pages[Number(number)-1],'Table 5 '+label,
        kind==='SWD'?key:kind==='ADC'?'ADC12_IN0':instance+'_'+key))
    }
    return {kind,instance,group:'DEFAULT',source,signals,evidenceIds,mux:{}}
  })
  const candidate={id,identity,query:identity.mpn,purpose:'主控',pins,source}
  const resources:PinResources={ref,candidate,actual:{...actual,pins:sorted},fixed,routes,requests}
  const result=allocatePins(resources,index)
  return result.ok?{ok:true,value:{resources:structuredClone(resources),allocation:result.value,index,evidence},warnings:[]}:result
}

/** Single rail, HSI, flash boot, SWD. Validate power, external loads, pull resistors and timing separately. */
export function controllerResources(input:ControllerInput,index:EvidenceIndex):Gate<Controller>{
  try{return bind(input,index)}catch{return reject('INPUT_INVALID','/controller','research','主控资料或证据不完整')}
}
