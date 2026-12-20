import {reject} from './fact.ts'
type Load={ref:string,pin:string,groundPin:string,rail:string,minMv:number,maxMv:number,bypassNf:number,count:number}
type Cap={ref:string,rail:string,ground:string,nf:number,ratedMv:number}
export function checkPower(domains:Record<string,number>,devices:Load[],connections:{pins:Record<string,string>,caps:Cap[]}){
  const used=new Set<string>()
  if(!devices.length||new Set(connections.caps.map(c=>c.ref)).size!==connections.caps.length)
    return reject('INPUT_INVALID','/power','research','缺负载或重复电容')
  for(const d of devices){
    const mv=domains[d.rail],path='/power/'+d.ref+'/'+d.pin
    if(![mv,d.minMv,d.maxMv,d.bypassNf,d.count].every(x=>Number.isFinite(x)&&x>0)||!Number.isInteger(d.count))
      return reject('SOURCE_UNVERIFIED',path,'research','电源条件缺失')
    if(mv<d.minMv||mv>d.maxMv||d.rail==='GND'||connections.pins[d.ref+'.'+d.pin]!==d.rail||
      connections.pins[d.ref+'.'+d.groundPin]!=='GND')return reject('ELECTRICAL',path,'proposal','供电范围或连接不符')
    const caps=connections.caps.filter(c=>!used.has(c.ref)&&c.rail===d.rail&&c.ground==='GND'&&
      c.nf===d.bypassNf&&Number.isFinite(c.ratedMv)&&c.ratedMv>=mv)
    if(caps.length<d.count)return reject('ELECTRICAL',path,'proposal','去耦规格或数量不符')
    caps.slice(0,d.count).forEach(c=>used.add(c.ref))
  }
  return {ok:true as const,value:[...used],warnings:[]}
}
