import {isDeepStrictEqual} from 'node:util'
import {exact,parseDatum,reject,type Datum,type EvidenceIndex,type Gate,type Issue} from './fact.ts'
import {lockDesign,type VerifiedDesign} from './placed.ts'
import {checkPowerTree,type PowerBudget,type PowerCharge,type PowerTree} from './power-tree.ts'
import type {SupportMatch} from './support-library.ts'

type Group='sources'|'regulators'|'loads'|'caps'
type Pull={ref:string,rail:string,pin:string,signalPin:string,signal:string,tie:'up'|'down',
  ohm:Datum<number>,tolerancePct:Datum<number>,ratedMw:Datum<number>}
type Port={ref:string,rail:string,pin:string[],groundPin:string[],loadMa:Datum<number>}
type SignalCap={ref:string,rail:string,signal:string,signalPin:string,groundPin:string,nf:Datum<number>,ratedMv:Datum<number>}
/** Independent host records, never inferred from proposed nets. Grounded entries are additional
 * worst-case currents (mA) on configuration pins, excluded from the device's own loadMa. */
export type PowerReview={source:string,deviceUuid:string,grounded?:Record<string,Datum<number>>} & (
  {[G in Group]:{group:G,row:PowerTree[G][number]}}[Group]|{group:'pulls',row:Pull}|{group:'ports',row:Port}|
  {group:'signalCaps',row:SignalCap})
type Input={design:VerifiedDesign,tree:PowerTree,index:EvidenceIndex,reviewed:readonly PowerReview[]}

function bind({design,tree,index,reviewed}:Input):Gate<PowerBudget>{
  const {compiled,library}=lockDesign(design)
  const actual=new Map(compiled.wiring.nets.flatMap(n=>n.pins.map(key=>[key,n.name] as const)))
  const drivers=new Map([...tree.sources,...tree.regulators].map(d=>[d.rail,d]))
  const seen=new Map<string,string>(),assigned=new Set<string>(),covered=new Set<string>()
  const charges:PowerCharge[]=[],warnings:Issue[]=[]
  const bad=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','核准器件、供电条件、额定值或原始依据缺失或冲突')
  const wrong=(key:string)=>reject('PIN_MISMATCH','/pins/'+key,'proposal','核对实际电源、回流或配置脚 '+key)
  const trusted=(id:string)=>index.get(id)==='manufacturer'||index.get(id)==='library'
  const number=(d:Datum<number>,current=false)=>{
    const value=parseDatum(d,(v):v is number=>typeof v==='number'&&v>=0,index,'/power')
    if(!value.ok||!value.value.evidenceIds.every(id=>trusted(id)||current&&index.get(id)==='user'))return NaN
    return value.value.fact.value??NaN
  }
  for(const [key,net] of Object.entries(tree.pins))if(actual.get(key)!==net)return wrong(key)
  for(const item of reviewed){
    const {ref,rail}=item.row,path='/reviewed/'+ref,device=library.get(ref),candidate=compiled.mapping.get(ref)
    const driver=drivers.get(rail),maxMv=driver?.maxMv.fact.value
    if(!device||!candidate||!trusted(item.source)||item.source!==candidate.source||device.deviceUuid!==item.deviceUuid||
      !driver||maxMv==null||!Number.isFinite(maxMv)||maxMv<=0)return bad(path)
    if(seen.has(ref)&&(item.group!=='loads'||seen.get(ref)!=='loads'))return bad(path)
    seen.set(ref,item.group)
    const bindPin=(pin:string,net:string)=>{
      const key=ref+'.'+pin
      if(!pin||Object.hasOwn(tree.pins,key)||assigned.has(key)||actual.get(key)!==net)return false
      assigned.add(key)
      return true
    }
    const charge=(key:string,loadMa:number,ids:string[])=>charges.push({ref:key,rail,loadMa,evidenceIds:[item.source,...ids]})
    const rating=(device as Partial<SupportMatch>).rating
    if(item.group==='pulls'&&rating?.kind!=='resistor')return bad(path+'/rating')
    if(item.group==='signalCaps'&&rating?.kind!=='bypass')return bad(path+'/rating')
    if(rating){
      if(rating.source!=='library'||!rating.description?.trim())return bad(path+'/rating')
      if(rating.kind==='bypass'){
        if(item.group!=='caps'&&item.group!=='signalCaps'||rating.nf!==item.row.nf.fact.value||rating.ratedMv!==item.row.ratedMv.fact.value)return bad(path+'/rating')
      }else if(rating.kind==='resistor'){
        if(item.group!=='pulls'||rating.ohm!==item.row.ohm.fact.value||rating.tolerancePct!==item.row.tolerancePct.fact.value||
          rating.ratedMw!==item.row.ratedMw.fact.value)return bad(path+'/rating')
      }else{
        if(rating.kind!=='header'||!['ports','sources','loads'].includes(item.group)||rating.count!==device.pads||
          !Number.isFinite(rating.ratedMa)||rating.ratedMa<=0)return bad(path+'/rating')
        const ma=item.group==='sources'?item.row.limitMa.fact.value:'loadMa' in item.row?item.row.loadMa.fact.value:null
        if(ma==null||ma>rating.ratedMa)return bad(path+'/ratedMa')
      }
      if(rating.ratedMv===null)warnings.push({code:'SOURCE_UNVERIFIED',path,level:'warn',remedy:'research',
        message:(rating.kind==='resistor'?'电阻':'排针')+'耐压未提供，需复核',evidenceIds:[item.source]})
      else if(!Number.isFinite(rating.ratedMv)||rating.ratedMv<maxMv)return bad(path+'/ratedMv')
    }
    if(item.group==='pulls'){
      const p=item.row
      if(!exact(p,'ref,rail,pin,signalPin,signal,tie,ohm,tolerancePct,ratedMw')||!['up','down'].includes(p.tie)||
        device.pads!==2||drivers.has(p.signal)||p.signal==='GND'||!bindPin(p.pin,p.tie==='up'?rail:'GND')||
        !bindPin(p.signalPin,p.signal))return wrong(ref)
      const ohm=number(p.ohm),tolerance=number(p.tolerancePct),rated=number(p.ratedMw)
      if(!(ohm>0&&tolerance>=0&&tolerance<100&&rated>0))return bad(path+'/resistance')
      const ma=maxMv/(ohm*(1-tolerance/100))
      if(ma*maxMv/1000>rated)return reject('ELECTRICAL',path+'/ratedMw','research','电阻最坏耗散超过额定功率')
      charge(ref,ma,[...p.ohm.evidenceIds,...p.tolerancePct.evidenceIds,...p.ratedMw.evidenceIds])
    }else if(item.group==='signalCaps'){
      const c=item.row
      if(!exact(c,'ref,rail,signal,signalPin,groundPin,nf,ratedMv')||device.pads!==2||drivers.has(c.signal)||
        c.signal==='GND'||!bindPin(c.signalPin,c.signal)||!bindPin(c.groundPin,'GND'))return wrong(ref)
      if(!(number(c.nf)>0&&number(c.ratedMv)>=maxMv))return bad(path+'/rating')
    }else if(item.group==='ports'){
      const p=item.row,ma=number(p.loadMa,true)
      if(!exact(p,'ref,rail,pin,groundPin,loadMa')||!Number.isFinite(ma)||!Array.isArray(p.pin)||!Array.isArray(p.groundPin)||
        !p.groundPin.length||!p.pin.length&&ma>0||!p.pin.every(pin=>bindPin(pin,rail))||
        !p.groundPin.every(pin=>bindPin(pin,'GND')))return wrong(ref)
      charge(ref,ma,p.loadMa.evidenceIds)
    }else{
      const key=ref+'/'+rail
      if(covered.has(key)||!tree[item.group].some(row=>isDeepStrictEqual(row,item.row)))return bad(path)
      covered.add(key)
    }
    for(const [pin,current] of Object.entries(item.grounded??{})){
      if(item.group!=='loads'||!bindPin(pin,'GND'))return wrong(ref+'.'+pin)
      charge(ref+'.'+pin,number(current,true),current.evidenceIds)
    }
  }
  if(covered.size!==tree.sources.length+tree.regulators.length+tree.loads.length+tree.caps.length)return bad('/power/rows')
  for(const [ref,candidate] of compiled.mapping){
    if(!seen.has(ref))return bad('/reviewed/'+ref)
    for(const pin of candidate.pins){
      const key=ref+'.'+pin.number,net=actual.get(key)
      if(!pin.evidenceIds.length||!pin.evidenceIds.every(trusted))return bad('/pins/'+key)
      if((net==='GND'||net&&drivers.has(net))&&!Object.hasOwn(tree.pins,key)&&!assigned.has(key))return wrong(key)
      if((pin.role==='power'||/^(?:[AD]?VDD|[AD]?VCC|VIN)\d*$/i.test(pin.label))&&(!net||!drivers.has(net)))return wrong(key)
      if((pin.role==='ground'||/^(?:[AD]?GND|[AD]?VSS)\d*$/i.test(pin.label))&&net!=='GND')return wrong(key)
    }
  }
  const result=checkPowerTree(tree,index,charges)
  if(result.ok)result.warnings.push(...warnings)
  return result
}

export function checkPowerDesign(input:Input):Gate<PowerBudget>{
  try{return bind(input)}catch{return reject('PART_MISMATCH','/power/design','research','编译清单、库件、脚表或电源核准记录不完整')}
}
