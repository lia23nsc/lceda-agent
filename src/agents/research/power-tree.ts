import {exact,orderIssues,parseDatum,reject,requireKnown,type Datum,type EvidenceIndex,type Gate,type Issue} from './fact.ts'
import {checkPower} from './power.ts'

const range=['minMv','maxMv'] as const
const fields={
  sources:[...range,'limitMa'],
  regulators:[...range,'limitMa','inputMinMv','inputMaxMv','dropoutMv','iqMa','inputNf','outputNf',
    'thetaJaCPerW','maxJunctionC','maxMw'],
  loads:[...range,'loadMa','count','bypassNf'],
  caps:['ratedMv','nf']
} as const
type Group=keyof typeof fields
type Row<G extends Group>={ref:string,rail:string,pin:string[],groundPin:string[]} &
  Record<typeof fields[G][number],number> & (G extends 'regulators'?{input:string,inputPin:string[]}:unknown)
type Bypass<T>={count:T,bypassNf:T}
type Entry<G extends Group>=Row<G> & {group:G,path:string,evidenceIds:string[],parallel?:Bypass<number>[]}
type Tree={ambientC:number|null,ambientIds:string[],pins:Record<string,string>} & {[G in Group]:Entry<G>[]}
/** `pins` projects only supply and return terminals from the actual netlist.
 * Each load represents one device/rail. List every physical pin and specify the total current once. */
export type PowerTree={ambientC:Datum<number>,pins:Record<string,string>} & {
  [G in Group]:({[K in keyof Row<G>]:K extends 'ref'|'rail'|'input'?string:Datum<Row<G>[K]>} &
    (G extends 'loads'?{parallel?:Bypass<Datum<number>>[]}:unknown))[]
}
export type PowerCharge={ref:string,rail:string,loadMa:number,evidenceIds:string[]}
export type PowerBudget={
  rails:{ref:string,rail:string,minMv:number,maxMv:number,limitMa:number,loadMa:number,remainingMa:number,evidenceIds:string[]}[]
  loads:(PowerCharge & {lowerHeadroomMv:number,upperHeadroomMv:number})[]
  branches:PowerCharge[]
  regulators:{ref:string,input:string,rail:string,inputMa:number,headroomMv:number,dissipationMw:number,riseC:number,
    junctionC:number,maxJunctionC:number,maxMw:number,evidenceIds:string[]}[]
  caps:string[]
}

const net=(s:unknown):s is string=>typeof s==='string'&&/^[A-Za-z0-9_+-]{1,40}$/.test(s)&&!/^(GND|NC)$/i.test(s)
const pinList=(v:unknown):v is string[]=>Array.isArray(v)&&v.length>0&&new Set(v).size===v.length&&
  [...v].every(x=>typeof x==='string'&&/^[a-zA-Z0-9]{1,32}$/.test(x))
const unique=(ids:string[])=>[...new Set(ids)].sort()

function parse(raw:unknown,index:EvidenceIndex):Gate<Tree>{
  const bad=(path:string)=>reject('INPUT_INVALID',path,'research','字段、范围、脚号或位号不合法')
  if(!exact(raw,'ambientC,pins,sources,regulators,loads,caps')||!raw.pins||typeof raw.pins!=='object'||Array.isArray(raw.pins))return bad('/power')
  const ambient=parseDatum(raw.ambientC,(n):n is number=>typeof n==='number'&&n> -273.15,index,'/ambientC')
  if(!ambient.ok)return ambient
  if(ambient.value.fact.source==='assumption')return bad('/ambientC')
  if(ambient.value.evidenceIds.some(id=>index.get(id)==='library'))return bad('/ambientC')
  const tree:Tree={ambientC:ambient.value.fact.value,ambientIds:ambient.value.evidenceIds,pins:raw.pins as Tree['pins'],sources:[],regulators:[],loads:[],caps:[]}
  const seen=new Map<string,Set<string>>(),driven=new Set<string>()
  for(const group of Object.keys(fields) as Group[]){
    const rows=raw[group],ldo=group==='regulators'
    if(!Array.isArray(rows)||rows.length>256||!rows.length&&(group==='sources'||group==='loads'))return bad('/'+group)
    const pins=ldo?['pin','groundPin','inputPin']:['pin','groundPin']
    const keys=[...pins,...fields[group]]
    for(const [i,row] of rows.entries()){
      const path=`/${group}/${i}`
      const parallel=group==='loads'&&row&&Object.hasOwn(row,'parallel')
      if(!exact(row,(ldo?'ref,rail,input,':'ref,rail,')+keys.join(',')+(parallel?',parallel':''))||
        typeof row.ref!=='string'||!/^[A-Z]+[1-9]\d*$/.test(row.ref))return bad(path)
      const {rail,ref}=row
      if(!net(rail))return bad(path+'/rail')
      if(ldo&&!net(row.input))return bad(path+'/input')
      const used=seen.get(ref)
      if(used&&(group!=='loads'||used.has(rail)||used.has('*')))return bad(path+'/ref')
      seen.set(ref,(used??new Set<string>()).add(group==='loads'?rail:'*'))
      if(group==='sources'||ldo){
        if(driven.has(rail.toUpperCase()))return reject('ELECTRICAL',path+'/rail','proposal',rail+' 重复驱动或网络同名')
        driven.add(rail.toUpperCase())
      }
      const values:Record<string,unknown>={ref,rail,group,path,...(ldo?{input:row.input}:{})},ids:string[]=[]
      for(const k of keys){
        const at=path+'/'+k,isPin=pins.includes(k)
        const d=parseDatum(row[k],(v):v is number|string[]=>isPin?pinList(v):typeof v==='number'&&
          (['iqMa','count','bypassNf','inputNf','outputNf'].includes(k)?v>=0:v>0)&&
          (k!=='count'||Number.isSafeInteger(v)),index,at)
        if(!d.ok)return d
        const value=requireKnown(d.value,at,'research')
        if(!value.ok)return value
        const allowed=isPin||group==='caps'?['manufacturer','library']:group==='sources'||k==='loadMa'?['manufacturer','user','derived']:['manufacturer']
        if(!d.value.evidenceIds.every(id=>allowed.includes(index.get(id)!)))
          return reject('SOURCE_UNVERIFIED',at,'research','脚表和电容需原厂或库依据，其他器件额定值需原厂依据',d.value.evidenceIds)
        values[k]=value.value
        ids.push(...d.value.evidenceIds)
      }
      if(parallel){
        const at=path+'/parallel',groups:Bypass<number>[]=[]
        if(!Array.isArray(row.parallel)||!row.parallel.length||row.parallel.length>32)return bad(at)
        for(const [j,spec] of row.parallel.entries()){
          if(!exact(spec,'count,bypassNf'))return bad(at+'/'+j)
          const pair={} as Bypass<number>
          for(const key of ['count','bypassNf'] as const){
            const field=at+'/'+j+'/'+key
            const d=parseDatum(spec[key],(v):v is number=>typeof v==='number'&&v>0&&
              (key!=='count'||Number.isSafeInteger(v)),index,field)
            if(!d.ok)return d
            const known=requireKnown(d.value,field,'research')
            if(!known.ok)return known
            if(d.value.evidenceIds.some(id=>index.get(id)!=='manufacturer'))return bad(field)
            pair[key]=known.value
            ids.push(...d.value.evidenceIds)
          }
          groups.push(pair)
        }
        values.parallel=groups
      }
      values.evidenceIds=unique(ids)
      const target:unknown[]=tree[group]
      target.push(values)
    }
  }
  return {ok:true,value:tree,warnings:[]}
}

/** Static worst-case analysis for common-ground positive supplies. iqMa must bound ground current at load.
 * Use package and board specific thermal data. Input/output nF and bypass nF are exact qualified values.
 * The host binds the facts to reviewed parts and conditions before passing their evidence index. */
export function checkPowerTree(raw:unknown,index:EvidenceIndex,branches:readonly PowerCharge[]=[]):Gate<PowerBudget>{
  const parsed=parse(raw,index)
  if(!parsed.ok)return parsed
  const {sources,regulators,loads,caps,pins,ambientC,ambientIds}=parsed.value
  const drivers=[...sources,...regulators],byRail=new Map(drivers.map(d=>[d.rail,d]))
  const issues:Issue[]=[],used=new Map<string,string>()
  const block=(path:string,message:string,evidenceIds:string[],code='ELECTRICAL')=>{
    issues.push({code,path,message,evidenceIds,level:'block',remedy:'proposal'})
  }
  const failed=()=>({ok:false as const,issues:orderIssues(issues)})
  for(const d of [...drivers,...loads,...caps]){
    const bind=(numbers:string[],net:string)=>{
      for(const n of numbers){
        const key=d.ref+'.'+n
        if(!Object.hasOwn(pins,key)||pins[key]!==net||used.has(key)&&!(net==='GND'&&used.get(key)===net))
          block('/pins/'+key,key+' 应接 '+net+'，检查悬空、短接或引脚复用',d.evidenceIds,'PIN_MISMATCH')
        used.set(key,net)
      }
    }
    bind(d.pin,d.rail);bind(d.groundPin,'GND')
    if(d.group==='regulators'){
      bind(d.inputPin,d.input)
      if(!byRail.has(d.input))block(d.path+'/input',d.input+' 无上游供电',d.evidenceIds)
    }
    if(!byRail.has(d.rail))block(d.path+'/rail',d.rail+' 无供电',d.evidenceIds)
  }
  for(const key of Object.keys(pins))if(!used.has(key))
    block('/pins/'+key,'电源网表含未声明引脚 '+key,[],'PIN_MISMATCH')
  if(issues.length)return failed()

  // Enumerate every rail, including islands detached from all declared sources.
  const ordered=[...sources] as typeof drivers,seen=new Set(sources.map(d=>d.rail))
  const pending=new Set(regulators)
  while(pending.size){
    const before=pending.size
    for(const d of pending)if(seen.has(d.input)){ordered.push(d);seen.add(d.rail);pending.delete(d)}
    if(pending.size===before){
      for(const d of pending)block(d.path+'/input',`${d.input} → ${d.rail} 存在循环供电或依赖循环`,d.evidenceIds)
      return failed()
    }
  }

  const needs:Parameters<typeof checkPower>[1]=[]
  const demand=new Map<string,{ma:number,ids:string[]}>()
  function add(rail:string,ma:number,ids:string[]){
    const total=demand.get(rail)??{ma:0,ids:[]}
    demand.set(rail,{ma:total.ma+ma,ids:unique([...total.ids,...ids])})
  }
  const result:PowerBudget={rails:[],loads:[],branches:[],regulators:[],caps:[]}
  const refs=new Set([...drivers,...loads,...caps].map(d=>d.ref))
  for(const b of branches){
    if(!b||!byRail.has(b.rail)||!/^[A-Z]+[1-9]\d*(?:\.[a-zA-Z0-9]{1,32})?$/.test(b.ref)||refs.has(b.ref)||
      !Number.isFinite(b.loadMa)||b.loadMa<0||!Array.isArray(b.evidenceIds)||!b.evidenceIds.length||
      b.evidenceIds.some(id=>!index.has(id)||index.get(id)==='assumption'))
      return reject('SOURCE_UNVERIFIED','/branches','research','支路供电、电流或依据缺失，或支路重复计流')
    refs.add(b.ref)
    if(b.loadMa>0)add(b.rail,b.loadMa,b.evidenceIds)
    result.branches.push({...b,evidenceIds:unique(b.evidenceIds)})
  }
  for(const d of loads){
    const v=byRail.get(d.rail)!,ids=unique([...v.evidenceIds,...d.evidenceIds])
    if(v.minMv<d.minMv)block(d.path+'/minMv',`${d.rail} 最低 ${v.minMv} mV 低于 ${d.ref} 的 ${d.minMv} mV`,ids)
    if(v.maxMv>d.maxMv)block(d.path+'/maxMv',`${d.rail} 最高 ${v.maxMv} mV 超过 ${d.ref} 的 ${d.maxMv} mV`,ids)
    if(Boolean(d.count)!==Boolean(d.bypassNf))block(d.path+'/count','无去耦要求时容量与数量必须同时为零',ids)
    if(d.count)needs.push({...d,pin:d.pin[0],groundPin:d.groundPin[0]})
    for(const spec of d.parallel??[])needs.push({...d,...spec,pin:d.pin[0],groundPin:d.groundPin[0]})
    result.loads.push({ref:d.ref,rail:d.rail,loadMa:d.loadMa,lowerHeadroomMv:v.minMv-d.minMv,
      upperHeadroomMv:d.maxMv-v.maxMv,evidenceIds:ids})
    add(d.rail,d.loadMa,d.evidenceIds)
  }
  for(const c of caps){
    const v=byRail.get(c.rail)!
    if(c.ratedMv<v.maxMv)block(c.path+'/ratedMv',`${c.ref} 耐压低于 ${v.rail} 最高 ${v.maxMv} mV`,unique([...c.evidenceIds,...v.evidenceIds]))
  }
  for(const d of ordered.reverse()){
    const {ref,rail,minMv,maxMv,limitMa,path}=d,total=demand.get(rail)
    if(!total){block(path+'/rail',rail+' 未连接有效负载',d.evidenceIds);continue}
    const loadMa=total.ma,ids=unique([...total.ids,...d.evidenceIds])
    if(minMv>maxMv)block(path+'/minMv',rail+' 电压上下限颠倒',ids)
    if(loadMa>limitMa)block(path+'/limitMa',`${ref} ${rail} 需要 ${loadMa} mA，超过 ${limitMa} mA`,ids)
    result.rails.push({ref,rail,minMv,maxMv,loadMa,limitMa,remainingMa:limitMa-loadMa,evidenceIds:ids})
    if(d.group!=='regulators')continue
    if(ambientC===null)return reject('NEED_INPUT','/ambientC','user','请明确稳压器结温估算所需的最高环境温度')
    const {input,iqMa,maxMw,maxJunctionC}=d,v=byRail.get(input)!
    const evidenceIds=unique([...ids,...v.evidenceIds,...ambientIds])
    const headroomMv=v.minMv-maxMv-d.dropoutMv,inputMa=loadMa+iqMa
    const dissipationMw=((v.maxMv-minMv)*loadMa+v.maxMv*iqMa)/1000
    const riseC=dissipationMw*d.thetaJaCPerW/1000,junctionC=ambientC+riseC
    if(v.minMv<d.inputMinMv)block(path+'/inputMinMv',`${input} 最低 ${v.minMv} mV 低于 ${d.inputMinMv} mV`,evidenceIds)
    if(v.maxMv>d.inputMaxMv)block(path+'/inputMaxMv',`${input} 最高 ${v.maxMv} mV 超过 ${d.inputMaxMv} mV`,evidenceIds)
    if(headroomMv<0)block(path+'/dropoutMv',`${input} → ${rail} 压差缺 ${-headroomMv} mV`,evidenceIds)
    if(dissipationMw>maxMw)block(path+'/maxMw',`${ref} 耗散 ${dissipationMw} mW 超过 ${maxMw} mW`,evidenceIds)
    if(junctionC>maxJunctionC)block(path+'/maxJunctionC',`${ref} 估算结温 ${junctionC} °C 超过 ${maxJunctionC} °C`,evidenceIds)
    result.regulators.push({ref,input,rail,inputMa,headroomMv,dissipationMw,riseC,junctionC,maxJunctionC,maxMw,evidenceIds})
    add(input,inputMa,ids)
  }
  if(issues.length)return failed()
  for(const d of regulators){
    const base={ref:d.ref,groundPin:d.groundPin[0],count:1}
    if(d.inputNf)needs.push({...base,pin:d.inputPin[0],rail:d.input,minMv:d.inputMinMv,maxMv:d.inputMaxMv,bypassNf:d.inputNf})
    if(d.outputNf)needs.push({...base,pin:d.pin[0],rail:d.rail,minMv:d.minMv,maxMv:d.maxMv,bypassNf:d.outputNf})
  }
  if(needs.length){
    const domains=Object.fromEntries(drivers.map(d=>[d.rail,d.maxMv]))
    const check=checkPower(domains,needs,{pins,caps:caps.map(c=>({...c,ground:'GND'}))})
    if(!check.ok)return {ok:false,issues:check.issues.map(issue=>{
      const group=needs.filter(d=>issue.path===`/power/${d.ref}/${d.pin}`),need=group[0]
      if(!need)return issue
      const related=[...loads,...regulators,...caps].filter(d=>d.ref===need.ref||d.group==='caps'&&d.rail===need.rail)
      return {...issue,evidenceIds:unique(related.flatMap(d=>d.evidenceIds)),
        message:`${need.rail} 需要 ${group.map(d=>`${d.count} × ${d.bypassNf} nF`).join('、')}，${issue.message}`}
    })}
    result.caps=check.value
  }
  return {ok:true,value:result,warnings:[]}
}
