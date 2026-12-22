import type {LlmProvider} from '../../agent/types.ts'
import {designBrief,type DesignBrief} from '../design-brief.ts'
import {ModelFailure} from '../model-session.ts'
import {askJson,clarify,planDesign,type DesignPlan,type JsonIssue} from '../open-design.ts'
import {catalogCandidates,catalogPolicy} from './catalog.ts'
import {exact,reject,type Gate} from './fact.ts'
import {collectSources,validQuery,type SourceOptions,type SourceQuery,type OfficialSource} from './sources.ts'

export type ResearchPlan={
  brief:DesignBrief,design:DesignPlan,ref:string,
  candidateOrigin?:'catalog',
  candidates:{query:SourceQuery,source:Gate<OfficialSource>}[]
}
type Options=SourceOptions & {ref?:string,onIssue?:(issue:JsonIssue)=>void,catalog?:readonly SourceQuery[]}
const prompt='为指定器件提出候选。返回 {"candidates":[{"manufacturer":"厂商简称","family":"原厂产品系列名","mpn":"完整订货号","package":"封装名和脚数"}]}。'+
  '只用给定厂商目录。系列名须为订货号前缀，不含封装和包装后缀。TI 采用原厂 product 页面的大写产品名。'+
  'locked 有值时只返回该完整订货号。否则按适用性提出两个不同产品系列，优先常用卷带。不得包含禁用料号、网址、库编号或额外字段。'

function proposals(raw:unknown,brief:DesignBrief,locked:string|undefined,vendors:string[]){
  if(!exact(raw,'candidates')||!Array.isArray(raw.candidates)||!raw.candidates.every(validQuery))
    throw Error('每项仅含 manufacturer、family、mpn、package。mpn 必须以 family 开头，均为大写字母和数字或连字符。')
  const items:SourceQuery[]=raw.candidates
  if(locked?items.length!==1||items[0].mpn!==locked:items.length<2||items.length>4)
    throw Error(locked?'仅返回锁定的原厂订货号':'需 2–4 个候选')
  const families=new Set<string>(),ids=new Set<string>()
  const pkg=brief.userGoal.match(/\b(?:SOT|SC)-?\d+-\d+\b/i)?.[0]
  const normalize=(s:string)=>s.toUpperCase().replaceAll('-','')
  for(const q of items){
    const key=q.manufacturer+':'+q.family.toUpperCase()
    const id=q.mpn.toUpperCase()
    if(!vendors.includes(q.manufacturer))throw Error('不支持的厂商目录')
    if(families.has(key)||ids.has(id))throw Error('使用不同产品系列，同一芯片的不同包装不可重复')
    if(brief.excluded.some(f=>f.value===id||f.value===q.family.toUpperCase()))throw Error('排除用户禁用的器件')
    if(pkg&&normalize(pkg)!==normalize(q.package))throw Error('封装须保留用户指定的名称和脚数 '+pkg)
    families.add(key)
    ids.add(id)
  }
  return items
}

/** Research one position. A verified order is still not a qualified electrical choice. */
export async function researchParts(goal:string,provider:LlmProvider,options:Options={}):Promise<Gate<ResearchPlan>>{
  const brief=designBrief(goal)
  const question=clarify(brief.userGoal)??brief.conflicts[0]??brief.missing[0]??(!brief.inputMv?'请明确目标器件的供电电压。':undefined)
  if(question)return reject('NEED_INPUT','/goal','user',question)
  const catalog=options.catalog===undefined?undefined:await catalogCandidates(options.catalog,brief,options)
  if(catalog&&!catalog.ok)return catalog
  let design:DesignPlan
  try{
    design=await planDesign(goal,provider,options.onIssue,catalog?catalogPolicy(brief):undefined)
  }catch(e){
    return reject(e instanceof ModelFailure?e.message:'PLAN_INVALID','/design','proposal','规划失败，未检索器件')
  }
  if(design.questions.length)return reject('NEED_INPUT','/goal','user',design.questions.join(' '))
  const chips=design.parts.filter(p=>/^(?:U|IC)\d+$/.test(p.ref))
  const part=options.ref?design.parts.find(p=>p.ref===options.ref):chips.length===1?chips[0]:undefined
  if(!part)return reject('NEED_INPUT','/ref','user','请用 --ref 指定本轮研究的器件位号，可选 '+design.parts.map(p=>p.ref).join('、'))
  const locked=brief.locks.find(f=>f.value===part.query.trim().toUpperCase())?.value
  if(brief.locks.length&&!locked&&!options.ref)return reject('NEED_INPUT','/ref','user','指定料号未对应到目标器件，请明确器件与位号。')
  if(locked&&/^C\d{4,}$/.test(locked))return reject('NEED_INPUT','/ref','user','当前需先核对库编号对应的原厂订货号。')
  if(catalog){
    if(!chips.includes(part)||brief.locks.length&&!locked)return reject('NEED_INPUT','/ref','user','请将目录目标绑定到对应的芯片位号')
    return {ok:true,warnings:[],value:{brief,design,ref:part.ref,candidates:catalog.value,candidateOrigin:'catalog'}}
  }
  const vendors=['TI',...new Set((options.profiles??[]).map(p=>p.manufacturer))]
  let items:SourceQuery[]
  try{
    items=await askJson(provider,prompt,{goal:brief.userGoal,ref:part.ref,purpose:part.purpose,locked:locked??null,vendors},
      v=>proposals(v,brief,locked,vendors),options.onIssue)
  }catch(e){return reject(e instanceof ModelFailure?e.message:'PROPOSAL_INVALID','/candidates','proposal','候选未通过校验，未请求原厂资料')}
  const records=await collectSources(items,options)
  return {ok:true,warnings:[],value:{brief,design,ref:part.ref,candidates:items.map((query,i)=>({query,source:records[i]}))}}
}

export function sourceSummary({ref,design,candidates,candidateOrigin}:ResearchPlan){
  return {ref,...(candidateOrigin?{candidateOrigin}:{}),pending:design.parts.map(p=>p.ref).filter(r=>r!==ref),electrical:'UNVERIFIED',
    candidates:candidates.map(({query,source})=>{
      if(!source.ok)return {ok:false,query,issues:source.issues}
      const {order,sha256,cached,fetchedAt}=source.value
      return {ok:true,query,order:{...order,productPage:order.productPage.split(/[?#]/)[0]},sha256,cached,fetchedAt}
    })}
}
