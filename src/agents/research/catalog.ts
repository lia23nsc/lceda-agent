import type {DesignBrief} from '../design-brief.ts'
import type {DesignPlan} from '../open-design.ts'
import {reject,type Gate} from './fact.ts'
import {fitsPort,headerRequest} from './netlist.ts'
import {logicRequest} from './selection.ts'
import {collectSources,matchesPackage,validQuery,type OfficialSource,type SourceOptions,type SourceQuery} from './sources.ts'

type Candidate={query:SourceQuery,source:Gate<OfficialSource>}

/** Only importSources' TI profile is currently available. No network or model fallback. */
export async function catalogCandidates(rows:readonly SourceQuery[],brief:DesignBrief,
  {cacheDir,clock}:Pick<SourceOptions,'cacheDir'|'clock'>):Promise<Gate<Candidate[]>>{
  if(!Array.isArray(rows)||!rows.length||rows.length>4||!rows.every(q=>validQuery(q)&&q.manufacturer==='TI')||
      new Set(rows.map(q=>q.mpn)).size!==rows.length)
    return reject('INPUT_INVALID','/catalog','operator','请提供 1–4 个已导入且订货号不重复的 TI 目录项')
  const {userGoal,locks,excluded}=brief,lock=locks[0]?.value
  const pkg=[...userGoal.matchAll(/\b(?:T?SOT|SC)-?\d+-\d+\b|\b(?:T?SSOP|SOIC|L?QFP|QFN)-?\d+\b/gi)]
    .map(m=>m[0].toUpperCase())
  const vendors=[...userGoal.matchAll(/(?:厂商|厂家|制造商|品牌)[为是：:\s]*(Texas\s+Instruments\b|[a-z]+|德州仪器)/gi)]
  if(locks.length>1||new Set(pkg).size>1||vendors.some(m=>!/^(?:TI|Texas\s+Instruments|德州仪器)$/i.test(m[1]))||
    /(?:不要|不使用|不用|禁用|禁止使用|排除|不能用)\s*(?:TI\b|Texas\s+Instruments|德州仪器)/i.test(userGoal))
    return reject('NEED_INPUT','/goal','user','请核对单一目标的厂商、封装及锁定料号与本地资料范围')
  const selected:SourceQuery[]=rows.filter(q=>(!lock||q.mpn===lock)&&
    !excluded.some(e=>e.value===q.mpn||e.value===q.family)).map(q=>({...q}))
  const missing=()=>reject('SOURCE_REQUIRED','/catalog','operator',lock?'缺少锁定料号对应的有效原厂资料':'需要至少两个不同系列的合规原厂资料')
  if(!selected.length)return missing()
  const records=await collectSources(selected,{cacheDir,clock})
  const value:Candidate[]=[]
  for(const [i,source] of records.entries()){
    if(!source.ok)return source
    if(pkg.length&&!matchesPackage(pkg[0],source.value.order))continue
    const query=selected[i]
    if(!value.some(c=>c.query.family===query.family))value.push({query,source})
  }
  return value.length<(lock?1:2)?missing():{ok:true,value,warnings:[]}
}

export function catalogPolicy(brief:DesignBrief){
  const logic=logicRequest(brief).ok&&headerRequest(brief).ok
  const hint='使用原厂目录选型。用户未指定具体型号时 query 只写功能和规格，禁止猜测型号。'+
    (logic?'单电源静态逻辑按芯片电源脚规划去耦，每脚一只。排针不另配电容，容值待手册核验。排针按用户指定的间距和针数填写规格，purpose 分别写输入排针或输出排针。':'')
  return {hint,review:planIssue}
}

/** Count only explicitly requested supporting roles. The model must supply the parts itself. */
function planIssue(brief:DesignBrief,{parts}:DesignPlan){
  const {userGoal}=brief
  const missing:string[]=[]
  if(!parts.some(p=>/^(U|IC)\d+$/.test(p.ref)))missing.push('目标芯片及其位号')
  const goal=userGoal.replace(/(?:不需要|不用|不要|无需|无)\s*(?:去耦|旁路|排针)/g,'')
  const counts=[...goal.matchAll(/(\d+|[一二两三四五六七八九十])\s*[只个组]\s*排针/g)]
    .map(m=>Number(m[1])||'零一二三四五六七八九十'.indexOf(m[1].replace('两','二')))
  const headers=Math.max(...counts,/输入排针/.test(goal)&&/输出排针/.test(goal)?2:Number(goal.includes('排针')))
  if(headers>parts.filter(p=>/排针|HDR|header/i.test(p.query+p.purpose)).length)missing.push('用户明确要求的排针接口')
  if(/去耦|旁路/.test(goal)&&!parts.some(p=>/^C\d+$/.test(p.ref)))missing.push('去耦或旁路器件')
  if(missing.length)return '缺少'+missing.join('、')
  const ports=headerRequest(brief)
  if(logicRequest(brief).ok&&ports.ok){
    const caps=parts.filter(p=>/^C\d+$/.test(p.ref))
    if(caps.length>1)return `单电源静态逻辑的去耦重复，请移除 ${caps.slice(1).map(c=>c.ref).join('、')}，只保留 ${caps[0].ref} 一只去耦。排针不另配。规格待查手册`
    if(parts.length!==4)return '仅保留需求定义的芯片、接口及必要去耦，若有其他要求请追问。'
    for(const [i,port] of ports.value.entries())if(parts.filter(p=>fitsPort(p,port,i===0)).length!==1)
      return `请单独列出${port.pitchMm}mm ${port.count}P ${i===0?'输入排针':'输出排针'}，用 J 位号，标明单一方向，核对间距和针数。`
  }
}
