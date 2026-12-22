import {isDeepStrictEqual} from 'node:util'
import {acceptsDevice,checkPartRequirements,type DesignBrief} from '../design-brief.ts'
import {parsePlan,type DesignPlan} from '../open-design.ts'
import {compileProposal,type Candidate} from './compile.ts'
import {checkPinLabels} from './cross.ts'
import {reject,type Gate,type Issue} from './fact.ts'
import type {LibraryMatch} from './library-match.ts'
import {validateTable,type TruthTable} from './logic-graph.ts'
import {checkPower} from './power.ts'
import {logicRequest,qualifies,type Selection} from './selection.ts'
import type {SupportMatch,SupportSpec} from './support-library.ts'

type Port=Extract<SupportSpec,{kind:'header'}> & {nets:string[]}
type Input={brief:DesignBrief,design:DesignPlan,choice:Selection,support:SupportMatch[]}
type Compiled=Extract<ReturnType<typeof compileProposal>,{ok:true}>['value']

/** The interface order belongs to the user. Never infer it from the order of model parts or library pins. */
export function headerRequest(brief:DesignBrief,table?:TruthTable):Gate<Port[]>{
  if(table!==undefined){
    const checked=validateTable(table)
    if(!checked.ok)return checked
  }
  const goal=brief.userGoal
  const spec=/(?<![\d.\-])(\d+(?:\.\d+)?)\s*mm\s*(\d+|[二两双三四五六])\s*(?:针|P)\s*(输入|输出)\s*排针\s*按\s*([A-Z0-9_、，,\s]+?)\s*排列/gi
  const fail=()=>reject('NEED_INPUT','/goal/headers','user','请分别明确输入和输出排针的间距、针数、从 1 脚起的信号顺序及手册去耦要求。当前限单排直插公针和无极性去耦。')
  const matches=[...goal.matchAll(spec)],rest=goal.replace(spec,'')
  if(matches.length!==2||brief.interfaces.length||!/(?:按|依据|根据)(?:原厂|数据)?手册去耦/.test(goal)||
    /排针|倒序|反序|反接|对调|交换|指示灯|LED|排母|双排|卧式|贴片|连接器|电阻|开关|(?:另|增|添|再)加|不要|取消|不(?:需要?|用|加|接|要|允许)?去耦|不按|\d\s*[npμu]F/i.test(rest))return fail()
  const ports:Port[]=[]
  for(const direction of ['输入','输出']){
    const m=matches.find(x=>x[3]===direction)
    if(!m)return fail()
    const pitchMm=Number(m[1]),count=Number(m[2])||'零一二三四五六'.indexOf(m[2].replace(/[两双]/,'二'))
    const nets=m[4].trim().toUpperCase().split(/\s*[、，,]\s*|\s+/)
    const expected=direction==='输入'?['VCC','GND',...(table?.inputs??['A','B'])]:['GND',...(table?.outputs??['Y'])]
    if(!Number.isFinite(pitchMm)||pitchMm<=0||count!==nets.length||
      [...nets].sort().join(',')!==expected.map(n=>n.toUpperCase()).sort().join(','))return fail()
    ports.push({kind:'header',pitchMm,count,nets})
  }
  return {ok:true,value:ports,warnings:[]}
}

export function fitsPort(p:DesignPlan['parts'][number],port:Port,input:boolean){
  const text=p.query+' '+p.purpose
  if(!/^(J|P|H|CN)\d+$/.test(p.ref)||!(input?/输入|\binput\b/i:/输出|\boutput\b/i).test(text)||
    (input?/输出|\boutput\b/i:/输入|\binput\b/i).test(text))return false
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s*mm/gi)].every(m=>+m[1]===port.pitchMm)&&
    [...text.matchAll(/(\d+)\s*(?:针|P(?:in)?\b)/gi)].every(m=>+m[1]===port.count)
}

const bad=(path:string)=>reject('PART_MISMATCH',path,'research','检查规划用途、库身份、脚号和额定条件')
type Result=Gate<{compiled:Compiled,library:Map<string,LibraryMatch>}>

export function compileLogic({brief,design,choice,support}:Input):Result{
  const request=logicRequest(brief),headers=headerRequest(brief)
  if(!request.ok)return request
  if(!headers.ok)return headers
  const {ref}=choice,ports=headers.value
  try{parsePlan(design);checkPartRequirements(brief,design.parts)}catch{return bad('/design')}
  if(design.questions.length||design.parts.length!==4||brief.locks.some(l=>l.value!==choice.selected.mpn))return bad('/selection')
  const parts=[design.parts.find(p=>p.ref===ref),...ports.map((port,i)=>design.parts.find(p=>fitsPort(p,port,i===0))),
    design.parts.find(p=>/^C\d+$/.test(p.ref)&&/去耦|旁路|bypass|decoupl/i.test(p.query+' '+p.purpose))]
  return compileMatched({brief,design,request:request.value,ports,parts,support,
    gates:[{choice,logic:request.value.logic,nets:choice.selected.reading.pins}]})
}

type Matched={brief:DesignBrief,design:Pick<DesignPlan,'title'|'modules'>,request:{supplyV:number,package:string},ports:Port[],
  parts:(DesignPlan['parts'][number]|undefined)[],support:SupportMatch[],gates:{choice:Selection,logic:string,nets:string[]}[]}

/** Bind each chip to its own datasheet pin order and capacitor before checking the whole rail. */
export function compileMatched({brief,design,request,ports,parts,support,gates}:Matched):Result{
  const size=gates.length,mv=request.supplyV*1000
  if(!size||ports.length!==2||support.length!==2+size||parts.length!==size+support.length)return bad('/selection')
  const components=[...gates.map(g=>g.choice.selected.library),...support]
  const connections=[...gates.map(g=>g.nets),...ports.map(p=>p.nets),...gates.map(()=>['VCC','GND'])]
  const warnings:Issue[]=[],library=new Map<string,LibraryMatch>(),candidates:Candidate[]=[]
  const proposal=[],caps:{nf:number,ratedMv:number}[]=[]
  const identity=(i:number)=>{
    const d=components[i],selected=gates[i]?.choice.selected
    return {...d,pins:d.pins.toSorted((a,b)=>Number(a.number)-Number(b.number)),reading:selected?.reading,sha256:selected?.sha256}
  }
  for(const [i,d] of components.entries()){
    const part=parts[i],nets=connections[i],path='/parts/'+(part?.ref??i)
    if(!part||library.has(part.ref)||!acceptsDevice(brief,part.query,d.mpn,d.lcsc)||!/^C[1-9]\d*$/.test(d.lcsc)||
      d.libraryUuid==='project'||components[0].libraryUuid!==d.libraryUuid||d.pads!==nets.length||
      ![d.manufacturer,d.mpn,d.package,d.libraryUuid,d.deviceUuid,d.footprintUuid,d.symbolUuid].every(v=>v?.trim()))return bad(path)
    const gate=gates[i],selected=gate?.choice.selected
    if(gate){
      if(part.ref!==gate.choice.ref||!/^(?:IC|U)\d+$/.test(part.ref)||selected.mpn!==d.mpn||!/^[a-f0-9]{64}$/.test(selected.sha256)||
        d.package.toUpperCase().replaceAll('-','')!==request.package.replaceAll('-','')||
        !qualifies(selected.reading,{...request,logic:gate.logic}))return bad(path)
    }else{
      const rating=support[i-size].rating,port=ports[i-size]
      if(rating.source!=='library'||!rating.description.trim())return bad(path)
      if(port){
        if(rating.kind!=='header'||rating.count!==port.count||rating.pitchMm!==port.pitchMm||
          !Number.isFinite(rating.ratedMa)||rating.ratedMa<=0)return bad(path)
        if(rating.ratedMv===null)warnings.push({code:'SOURCE_UNVERIFIED',path,level:'warn',remedy:'research',
          message:'排针未提供耐压，需复核',evidenceIds:[d.deviceUuid]})
        else if(!Number.isFinite(rating.ratedMv)||rating.ratedMv<mv)return bad(path)
      }else{
        if(rating.kind!=='bypass'||rating.nf!==gates[caps.length].choice.selected.reading.nf||
          !Number.isFinite(rating.ratedMv)||rating.ratedMv<mv)return bad(path)
        caps.push(rating)
      }
    }
    try{checkPinLabels(selected?.reading.pins??nets.map((_,j)=>String(j+1)),d.pins)}catch{return bad(path+'/pins')}
    const prior=components.findIndex(c=>c.deviceUuid===d.deviceUuid||c.lcsc===d.lcsc||
      size>1&&c.mpn===d.mpn&&c.manufacturer===d.manufacturer)
    if(prior!==i&&(size===1||!isDeepStrictEqual(identity(i),identity(prior))))return bad(path)
    const {manufacturer,mpn,package:pkg}=d,id='K'+(i+1)
    const source=selected?.sha256??d.deviceUuid
    library.set(part.ref,d)
    candidates.push({id,identity:{manufacturer,mpn,package:pkg},query:mpn,purpose:part.purpose,source,
      pins:d.pins.map(({number,name})=>({number,label:name,role:nets[Number(number)-1],policy:'connect',evidenceIds:[source]}))})
    proposal.push({ref:part.ref,spec:id,pins:Object.fromEntries(nets.map((name,j)=>[String(j+1),name]))})
  }
  const r=compileProposal({parts:proposal},{candidates,check(actual){
    const pins=Object.fromEntries(actual.flatMap(p=>Object.entries(p.pins).map(([k,v])=>[p.ref+'.'+k,v])))
    const loads=gates.map(({choice:{ref,selected:{reading}}})=>{
      const pin=(name:string)=>String(reading.pins.indexOf(name)+1)
      return {ref,pin:pin('VCC'),groundPin:pin('GND'),rail:'VCC',minMv:reading.minV*1000,
        maxMv:reading.maxV*1000,bypassNf:reading.nf,count:1}
    })
    return checkPower({VCC:mv},loads,{pins,caps:caps.map(({nf,ratedMv},i)=>{
      const c=actual[size+2+i]
      return {ref:c.ref,rail:c.pins[1],ground:c.pins[2],nf,ratedMv}
    })})
  }})
  if(!r.ok)return r
  r.value.plan.title=design.title
  r.value.plan.modules=design.modules.slice()
  return {ok:true,value:{compiled:r.value,library},warnings:[...warnings,...r.warnings]}
}
