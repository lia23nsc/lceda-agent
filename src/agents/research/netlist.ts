import {acceptsDevice,checkPartRequirements,type DesignBrief} from '../design-brief.ts'
import {parsePlan,type DesignPlan} from '../open-design.ts'
import {compileProposal,type Candidate} from './compile.ts'
import {checkPinLabels} from './cross.ts'
import {reject,type Gate,type Issue} from './fact.ts'
import type {LibraryMatch} from './library-match.ts'
import {checkPower} from './power.ts'
import {logicRequest,qualifies,type Selection} from './selection.ts'
import type {SupportMatch,SupportSpec} from './support-library.ts'

type Port=Extract<SupportSpec,{kind:'header'}> & {nets:string[]}
type Input={brief:DesignBrief,design:DesignPlan,choice:Selection,support:SupportMatch[]}
type Compiled=Extract<ReturnType<typeof compileProposal>,{ok:true}>['value']

/** The interface order belongs to the user. Never infer it from the order of model parts or library pins. */
export function headerRequest(brief:DesignBrief):Gate<Port[]>{
  const goal=brief.userGoal
  const spec=/(?<![\d.\-])(\d+(?:\.\d+)?)\s*mm\s*(\d+|四|两|二|双)\s*(?:针|P)\s*(输入|输出)\s*排针\s*按\s*([A-Z0-9、，,\s]+?)\s*排列/gi
  const fail=()=>reject('NEED_INPUT','/goal/headers','user','请分别明确输入和输出排针的间距、针数、从 1 脚起的信号顺序及手册去耦要求。当前限单排直插公针和无极性去耦。')
  const matches=[...goal.matchAll(spec)],rest=goal.replace(spec,'')
  if(matches.length!==2||brief.interfaces.length||!/(?:按|依据|根据)(?:原厂|数据)?手册去耦/.test(goal)||
    /排针|倒序|反序|反接|对调|交换|指示灯|LED|排母|双排|卧式|贴片|连接器|电阻|开关|(?:另|增|添|再)加|不要|取消|不(?:需要?|用|加|接|要|允许)?去耦|不按|\d\s*[npμu]F/i.test(rest))return fail()
  const ports:Port[]=[]
  for(const direction of ['输入','输出']){
    const m=matches.find(x=>x[3]===direction)
    if(!m)return fail()
    const pitchMm=Number(m[1]),count=m[2]==='四'?4:/两|二|双/.test(m[2])?2:Number(m[2])
    const nets=m[4].trim().toUpperCase().split(/\s*[、，,]\s*|\s+/)
    if(!Number.isFinite(pitchMm)||pitchMm<=0||count!==nets.length||
      [...nets].sort().join(',')!==(direction==='输入'?'A,B,GND,VCC':'GND,Y'))return fail()
    ports.push({kind:'header',pitchMm,count,nets})
  }
  return {ok:true,value:ports,warnings:[]}
}

function fitsPort(p:DesignPlan['parts'][number],port:Port,input:boolean){
  const text=p.query+' '+p.purpose
  if(!/^(J|P|H|CN)\d+$/.test(p.ref)||!(input?/输入|\binput\b/i:/输出|\boutput\b/i).test(text)||
    (input?/输出|\boutput\b/i:/输入|\binput\b/i).test(text))return false
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s*mm/gi)].every(m=>+m[1]===port.pitchMm)&&
    [...text.matchAll(/(\d+)\s*(?:针|P(?:in)?\b)/gi)].every(m=>+m[1]===port.count)
}

export function compileLogic({brief,design,choice,support}:Input):Gate<{compiled:Compiled,library:Map<string,LibraryMatch>}>{
  const request=logicRequest(brief),headers=headerRequest(brief)
  if(!request.ok)return request
  if(!headers.ok)return headers
  const bad=(path:string)=>reject('PART_MISMATCH',path,'research','检查规划用途、库身份、脚号和额定条件')
  const {selected:{reading,mpn,library:chip,sha256},ref}=choice
  const {supplyV}=request.value,mv=supplyV*1000
  const ports=headers.value
  try{parsePlan(design);checkPartRequirements(brief,design.parts)}catch{return bad('/design')}
  if(design.questions.length||design.parts.length!==4||support.length!==3||!qualifies(reading,request.value)||
    !/^(?:IC|U)\d+$/.test(ref)||mpn!==chip.mpn||!/^([a-f0-9]{64})$/.test(sha256)||
    chip.package.toUpperCase().replaceAll('-','')!==request.value.package.replaceAll('-','')||
    brief.locks.some(l=>l.value!==mpn))return bad('/selection')
  const parts=[design.parts.find(p=>p.ref===ref),...ports.map((port,i)=>design.parts.find(p=>fitsPort(p,port,i===0))),
    design.parts.find(p=>/^C\d+$/.test(p.ref)&&/去耦|旁路|bypass|decoupl/i.test(p.query+' '+p.purpose))]
  const components=[chip,...support],cap=support[2].rating
  if(cap.kind!=='bypass'||cap.nf!==reading.nf||cap.ratedMv<mv||!Number.isFinite(cap.ratedMv))return bad('/bypass')
  const warnings:Issue[]=[],library=new Map<string,LibraryMatch>(),candidates:Candidate[]=[]
  const connections=[reading.pins,...ports.map(p=>p.nets),['VCC','GND']]
  const proposal=[]
  for(const [i,d] of components.entries()){
    const part=parts[i],nets=connections[i],path='/parts/'+(part?.ref??i)
    if(!part||library.has(part.ref)||!acceptsDevice(brief,part.query,d.mpn,d.lcsc)||!/^C[1-9]\d*$/.test(d.lcsc)||
      d.libraryUuid==='project'||chip.libraryUuid!==d.libraryUuid||d.pads!==nets.length||
      ![d.manufacturer,d.mpn,d.package,d.libraryUuid,d.deviceUuid,d.footprintUuid,d.symbolUuid].every(v=>v?.trim())||
      [...library.values()].some(c=>c.deviceUuid===d.deviceUuid||c.lcsc===d.lcsc))return bad(path)
    if(i>0){
      const rating=support[i-1].rating,port=ports[i-1]
      if(rating.source!=='library'||!rating.description.trim())return bad(path)
      if(port){
        if(rating.kind!=='header'||rating.count!==port.count||rating.pitchMm!==port.pitchMm||
          !Number.isFinite(rating.ratedMa)||rating.ratedMa<=0)return bad(path)
        if(rating.ratedMv===null)warnings.push({code:'SOURCE_UNVERIFIED',path,level:'warn',remedy:'research',
          message:'排针未提供耐压，需复核',evidenceIds:[d.deviceUuid]})
        else if(!Number.isFinite(rating.ratedMv)||rating.ratedMv<mv)return bad(path)
      }
    }
    try{checkPinLabels(i?nets.map((_,j)=>String(j+1)):reading.pins,d.pins)}catch{return bad(path+'/pins')}
    const {manufacturer,mpn,package:pkg}=d,id='K'+(i+1)
    const source=i?d.deviceUuid:sha256
    library.set(part.ref,d)
    candidates.push({id,identity:{manufacturer,mpn,package:pkg},query:mpn,purpose:part.purpose,source,
      pins:d.pins.map(({number,name})=>({number,label:name,role:nets[Number(number)-1],policy:'connect',evidenceIds:[source]}))})
    proposal.push({ref:part.ref,spec:id,pins:Object.fromEntries(nets.map((name,j)=>[String(j+1),name]))})
  }
  const pin=(name:string)=>String(reading.pins.indexOf(name)+1)
  const r=compileProposal({parts:proposal},{candidates,check(actual){
    const [u,,,c]=actual
    const pins=Object.fromEntries(Object.entries(u.pins).map(([k,v])=>[u.ref+'.'+k,v]))
    return checkPower({VCC:mv},[{ref,pin:pin('VCC'),groundPin:pin('GND'),rail:'VCC',minMv:reading.minV*1000,
      maxMv:reading.maxV*1000,bypassNf:reading.nf,count:1}],{pins,caps:[{ref:c.ref,rail:c.pins[1],ground:c.pins[2],nf:cap.nf,ratedMv:cap.ratedMv}]})
  }})
  if(!r.ok)return r
  r.value.plan.title=design.title
  r.value.plan.modules=design.modules.slice()
  return {ok:true,value:{compiled:r.value,library},warnings:[...warnings,...r.warnings]}
}
