import type {Component} from '../circuit.ts'
import type {PinMap} from '../open-design.ts'
import type {Candidate} from './compile.ts'
import {matchIdentity,type Identity} from './device.ts'
import {exact,orderIssues,reject,type EvidenceIndex,type EvidenceKind,type Gate,type Issue} from './fact.ts'

// Rx is VIL(max), VIH(min), permitted input ceiling. Tx is VOL(max), VOH(min), output ceiling.
type Levels={lowMv:number,highMv:number,maxMv:number}
type Range={minMv:number,maxMv:number}
type Endpoint={mode:'in',rx:Levels}|{mode:'out',tx:Levels}|{mode:'bidir',rx:Levels,tx:Levels}|
  {mode:'od',rx:Levels,volMv:number}|({mode:'analog-in'|'analog-out'} & Range)
const modes={I2C:{SCL:'od',SDA:'od'},UART:{TX:'out',RX:'in'},SWD:{SWDIO:'bidir',SWCLK:'in'},ADC:{IN:'analog-in'}} as const
type Kind=keyof typeof modes
type Evidence={evidenceIds:string[]}
type Route=Evidence & {kind:Kind,source:string,instance:string,group:string,mux:Record<string,string>,
  signals:Record<string,{pin:string,io:Endpoint}>}
type Request=Evidence & {id:string,kind:Kind,signals:Record<string,{net:string,peer:Endpoint}>,pullup?:Range,
  lock?:Evidence & {instance?:string,pins?:Record<string,string>}}
/** One request per bus. `instance` identifies an exclusive peripheral or ADC channel.
 * A route is one complete reviewed pin group. Shared mux fields must agree across groups.
 * Only pins with role `io` are freely assignable. Bind active clock, boot, reset and rails in fixed. */
export type PinResources={ref:string,candidate:Candidate,actual:Evidence & {identity:Identity,pins:PinMap['pins']},
  fixed:(Evidence & {pin:string,net:string})[],routes:Route[],requests:Request[]}
type Assignment=Evidence & Pick<Route,'kind'|'instance'|'group'|'mux'> & {id:string,pins:Record<string,string>}
export type PinAllocation={candidate:Candidate,part:Component,assignments:Assignment[]}

const token=(s:string)=>typeof s==='string'&&/^[A-Za-z0-9_+-]{1,40}$/.test(s)
const net=(s:string)=>token(s)&&s.toUpperCase()!=='NC'
const validLevel=(l:Levels)=>exact(l,'lowMv,highMv,maxMv')&&[l.lowMv,l.highMv,l.maxMv].every(Number.isFinite)&&
  0<=l.lowMv&&l.lowMv<l.highMv&&l.highMv<=l.maxMv
const range=(r:Range)=>Number.isFinite(r.minMv)&&Number.isFinite(r.maxMv)&&r.minMv>=0&&r.maxMv>=r.minMv
function valid(p:Endpoint){
  switch(p.mode){
    case 'in':return exact(p,'mode,rx')&&validLevel(p.rx)
    case 'out':return exact(p,'mode,tx')&&validLevel(p.tx)
    case 'bidir':return exact(p,'mode,rx,tx')&&validLevel(p.rx)&&validLevel(p.tx)
    case 'od':return exact(p,'mode,rx,volMv')&&validLevel(p.rx)&&Number.isFinite(p.volMv)&&p.volMv>=0
    case 'analog-in':case 'analog-out':return exact(p,'mode,minMv,maxMv')&&range(p)
  }
}
function compatible(io:Endpoint,peer:Endpoint,signal:string,pull?:Range){
  const drives=(tx:Levels,rx:Levels)=>tx.highMv>=rx.highMv&&tx.lowMv<=rx.lowMv&&tx.maxMv<=rx.maxMv
  switch(io.mode){
    case 'in':return peer.mode==='out'&&drives(peer.tx,io.rx)
    case 'out':return peer.mode==='in'&&drives(io.tx,peer.rx)
    case 'bidir':return peer.mode==='bidir'&&drives(io.tx,peer.rx)&&drives(peer.tx,io.rx)
    case 'od':{
      if(!pull||!(peer.mode==='od'||signal==='SCL'&&peer.mode==='in'))return false
      const low=peer.mode==='od'?Math.max(io.volMv,peer.volMv):io.volMv
      return [io,peer].every(p=>pull.minMv>=p.rx.highMv&&pull.maxMv<=p.rx.maxMv&&low<=p.rx.lowMv)
    }
    case 'analog-in':return peer.mode==='analog-out'&&io.minMv<=peer.minMv&&io.maxMv>=peer.maxMv
  }
}

function solve(input:PinResources,index:EvidenceIndex):Gate<PinAllocation>{
  const {ref,candidate,actual,fixed,routes,requests}=input
  const bad=(path:string)=>reject('INPUT_INVALID',path,'research','请核对信号组、物理脚号与单位')
  const unknown=(path:string)=>reject('SOURCE_UNVERIFIED',path,'research','请核对对应型号和版本的脚表、复用及电气证据')
  function proven(ids:string[],...kinds:EvidenceKind[]){
    return Array.isArray(ids)&&ids.length&&new Set(ids).size===ids.length&&[...ids].every(id=>!!id?.trim()&&kinds.includes(index.get(id)!))
  }
  if(!exact(input,'ref,candidate,actual,fixed,routes,requests')||!/^[A-Z]+[1-9]\d*$/.test(ref)||!candidate.source?.trim()||!token(candidate.id)||!Array.isArray(fixed)||
    !Array.isArray(routes)||!Array.isArray(requests)||!requests.length||requests.length>32||routes.length>256)return bad('/resources')
  if(!actual||!proven(actual.evidenceIds,'library'))return unknown('/actual')
  if(!matchIdentity(candidate.identity,actual.identity))return reject('IDENTITY_MISMATCH','/actual/identity','research','实际订货号、厂商或封装不符')
  const pins=new Map(candidate.pins.map(p=>[p.number,p]))
  if(!pins.size||pins.size!==candidate.pins.length||!Array.isArray(actual.pins)||actual.pins.length!==pins.size||
    new Set(actual.pins.map(p=>p.number)).size!==pins.size||actual.pins.some(p=>!token(p.number)||!p.name?.trim()||pins.get(p.number)?.label!==p.name))
    return reject('PIN_MISMATCH','/actual/pins','research','需逐脚核对完整官方脚号与名称')
  for(const p of pins.values())if(!p.role.trim()||!['connect','allowed-open','must-open'].includes(p.policy)||
    !proven(p.evidenceIds,'manufacturer','derived'))return unknown('/candidate/pins/'+p.number)

  const nets=new Map<string,string>(),owners=new Map<string,string>()
  for(const [i,{pin,net:name,evidenceIds}] of fixed.entries()){
    const p=pins.get(pin),path='/fixed/'+i
    if(!proven(evidenceIds,'manufacturer','derived','user'))return unknown(path)
    if(!exact(fixed[i],'pin,net,evidenceIds')||!p||!net(name)||nets.has(pin)||p.policy==='must-open')return bad(path)
    const key=name.toUpperCase(),owner=owners.get(key)
    if(owner&&(!(p.role==='power'||p.role==='ground')||owner!==p.role||![...nets.values()].includes(name)))
      return reject('ELECTRICAL',path,'proposal','固定网络重复或冲突 '+name,evidenceIds)
    nets.set(pin,name);owners.set(key,p.role)
  }
  for(const role of ['power','ground'])if(!fixed.some(f=>pins.get(f.pin)?.role===role))return unknown('/fixed/'+role)
  const keys=new Set<string>()
  for(const [i,r] of routes.entries()){
    const path='/routes/'+i,key=r.instance+'/'+r.group
    if(!proven(r.evidenceIds,'manufacturer')||candidate.source!==r.source)return unknown(path)
    if(!exact(r,'kind,source,instance,group,mux,signals,evidenceIds')||!Object.hasOwn(modes,r.kind)||
      ![r.instance,r.group].every(token)||keys.has(key)||!r.mux||Array.isArray(r.mux)||
      typeof r.mux!=='object'||!Object.entries(r.mux).every(([k,v])=>token(k)&&token(v))||
      !exact(r.signals,Object.keys(modes[r.kind]).join(',')))return bad(path)
    keys.add(key)
    const group=new Set<string>()
    for(const [name,mode] of Object.entries(modes[r.kind])){
      const {pin,io}=r.signals[name]
      if(!exact(r.signals[name],'pin,io')||!pins.has(pin)||group.has(pin)||io.mode!==mode||!valid(io))return bad(path+'/signals/'+name)
      group.add(pin)
    }
  }

  const jobs:{q:Request,path:string,options:Route[]}[]=[],ids=new Set<string>()
  for(const [i,q] of requests.entries()){
    const path='/requests/'+i,{id,kind,signals,lock,pullup}=q
    if(!proven(q.evidenceIds,'manufacturer','derived'))return unknown(path)
    if(Object.keys(q).some(k=>!['id','kind','signals','pullup','lock','evidenceIds'].includes(k))||
      !token(id)||ids.has(id)||!Object.hasOwn(modes,kind)||!exact(signals,Object.keys(modes[kind]).join(',')))return bad(path)
    ids.add(id)
    if(kind==='I2C'?!exact(pullup,'minMv,maxMv')||!range(pullup):pullup!==undefined)return bad(path+'/pullup')
    if(lock!==undefined){
      if(!proven(lock.evidenceIds,'user','manufacturer','derived'))return unknown(path+'/lock')
      if(Object.keys(lock).some(k=>!['instance','pins','evidenceIds'].includes(k))||
        lock.instance!==undefined&&!token(lock.instance)||!lock.instance&&!Object.keys(lock.pins??{}).length||
        lock.pins!==undefined&&(!lock.pins||typeof lock.pins!=='object'||Array.isArray(lock.pins))||
        Object.entries(lock.pins??{}).some(([k,n])=>!Object.hasOwn(signals,k)||!pins.has(n)))return bad(path+'/lock')
    }
    for(const [k,{net:name,peer}] of Object.entries(signals)){
      if(!exact(signals[k],'net,peer')||!net(name)||!valid(peer))return bad(path+'/signals/'+k)
      if(owners.has(name.toUpperCase()))return reject('ELECTRICAL',path+'/signals/'+k,'proposal','网络已占用 '+name,q.evidenceIds)
      owners.set(name.toUpperCase(),id)
    }
    let options=routes.filter(r=>r.kind===kind&&(!lock?.instance||r.instance===lock.instance)&&
      Object.entries(lock?.pins??{}).every(([k,n])=>r.signals[k].pin===n))
    if(!options.length)return reject('PIN_MISMATCH',path,'research','无满足锁定条件的完整复用组',lock?.evidenceIds)
    for(const [k,{peer}] of Object.entries(signals)){
      const good=options.filter(r=>compatible(r.signals[k].io,peer,k,pullup))
      if(!good.length)return reject('ELECTRICAL',path+'/signals/'+k,'research','复核方向、电平门限、上拉或模拟电压范围',q.evidenceIds)
      options=good
    }
    jobs.push({q,path,options:options.sort((a,b)=>a.instance.localeCompare(b.instance)||a.group.localeCompare(b.group))})
  }
  jobs.sort((a,b)=>a.options.length-b.options.length||a.q.id.localeCompare(b.q.id))
  const selected:Assignment[]=[],issues:Issue[]=[]
  let visited=0
  function conflict(path:string,message:string,evidenceIds:string[]){
    issues.push({code:'PIN_MISMATCH',level:'block',remedy:'proposal',path,message,evidenceIds})
    return false
  }
  function choose(i:number):boolean{
    if(i===jobs.length){
      const missing=candidate.pins.find(p=>p.policy==='connect'&&!nets.has(p.number))
      return !missing||conflict('/candidate/pins/'+missing.number,'缺少必接引脚 '+missing.number,missing.evidenceIds)
    }
    const {q,path,options}=jobs[i]
    for(const {instance,group,signals,mux,evidenceIds} of options){
      if(++visited>4096)return false
      const clash=selected.find(s=>s.instance===instance||Object.entries(mux).some(([k,v])=>Object.hasOwn(s.mux,k)&&s.mux[k]!==v))
      if(clash){conflict(path,'实例或重映射与 '+clash.id+' 冲突',evidenceIds);continue}
      const entries=Object.entries(signals)
      const busy=entries.find(([,s])=>{
        const p=pins.get(s.pin)!
        return nets.has(s.pin)||p.policy==='must-open'||!(p.role==='io'||p.role==='debug'&&q.kind==='SWD')
      })
      if(busy){
        const [k,{pin}]=busy
        conflict(path+'/signals/'+k,ref+'.'+pin+' 已保留或连接至 '+(nets.get(pin)??pins.get(pin)!.role),evidenceIds)
        continue
      }
      for(const [k,{pin}] of entries)nets.set(pin,q.signals[k].net)
      selected.push({id:q.id,kind:q.kind,instance,group,mux,pins:Object.fromEntries(entries.map(([k,s])=>[k,s.pin])),
        evidenceIds:[...new Set([...q.evidenceIds,...evidenceIds,...(q.lock?.evidenceIds??[])])].sort()})
      if(choose(i+1))return true
      selected.pop()
      for(const [,{pin}] of entries)nets.delete(pin)
    }
    return false
  }
  if(!choose(0))return visited>4096?reject('BUDGET_EXHAUSTED','/requests','operator','请缩小复用候选范围'):{ok:false,issues:orderIssues(issues)}
  const part={ref,spec:candidate.id,pins:Object.fromEntries(candidate.pins.map(p=>[p.number,nets.get(p.number)??'NC']))}
  const mapped:Candidate={...candidate,pins:candidate.pins.map(p=>({...p,role:nets.get(p.number)??p.role,
    policy:nets.has(p.number)?'connect':'must-open'}))}
  return {ok:true,value:structuredClone({candidate:mapped,part,assignments:selected}),warnings:[]}
}

/** Allocate one complete group per interface. Check pull-up resistance, load and power budgets separately. */
export function allocatePins(input:PinResources,index:EvidenceIndex):Gate<PinAllocation>{
  try{return solve(input,index)}catch{return reject('INPUT_INVALID','/resources','research','引脚或接口数据不完整')}
}
