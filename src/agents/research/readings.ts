import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import type {LlmProvider} from '../../agent/types.ts'
import {ModelFailure} from '../model-session.ts'
import {askJson,type JsonIssue} from '../open-design.ts'
import {compareReadings,evidenceRows,locateProof,type Reading,type Row} from './cross.ts'
import {reject,type Gate} from './fact.ts'
import {matchesPackage,validQuery,type OfficialSource} from './sources.ts'

type Format='plain'|'layout'
type Page={page:number,text:string}
type Coordinate={page:number,line:number}
type Evidence={reading:Reading,proof:Coordinate[][]}

function extractPages(pdf:Buffer,format:Format):Page[]{
  const script=join(import.meta.dirname,'../../../scripts/research-pages.py')
  const output=execFileSync('uv',['run','--offline','--with','pypdf==7.4.2','python',script,'-','--'+format],
    {input:pdf,timeout:35000,maxBuffer:16000000,encoding:'utf8',stdio:['pipe','pipe','ignore'],windowsHide:true})
  return JSON.parse(output)
}

// Shorten only the model's view. locateProof still inspects every line of the original extraction.
function excerpt(rows:Row[]){
  const tables=new Set(rows.filter(r=>/\bpin (functions?|descriptions?|attributes?)\b/i.test(r.text)).map(r=>r.page))
  const include=new Set<number>()
  let skip=false
  for(const [i,{page,text}] of rows.entries()){
    if(page!==rows[i-1]?.page)skip=false
    if(/\.{4}/.test(text))continue
    const heading=text.match(/^(?:[\d.]+ )?(absolute maximum ratings|parameter measurement information|test circuit and voltage waveforms|recommended operating conditions|electrical characteristics)\b/i)
    if(heading)skip=/^(absolute|parameter|test)/i.test(heading[1])
    if(skip)continue
    if(tables.has(page)||heading||/\bgate\b|push.pull|open.(drain|collector)|\b[IV]O[HL]\b|(?:high|low).level output/i.test(text))include.add(i)
    if(/supply voltage\s*(?:operating|\d|$)|^operating \d|\d\s*-?\s*[µμun]F\b/i.test(text)){
      for(const j of [i-1,i,i+1])if(rows[j]?.page===page)include.add(j)
    }
  }
  return rows.filter((_,i)=>include.has(i)).map(({page,line,text})=>`[${page}:${line}] ${text}`)
}

function review(pages:Page[],family:string){
  if(!Array.isArray(pages)||!pages.length||pages.length>400||pages.reduce((n,p)=>n+p.text.length,0)>2_000_000||
    !pages.slice(0,3).some(p=>p.text.toUpperCase().split(/[^A-Z0-9-]+/).includes(family)))throw Error()
  const rows=excerpt(evidenceRows(pages,family,'review'))
  if(!rows.length||rows.some(r=>r.length>1024)||rows.join('\n').length>12000)throw Error()
  return {pages,rows}
}

const pinHint='pins 逐脚抄录 Pin Functions 表。以目标封装 code 列中物理脚号为键，英文脚名为值。必须覆盖 1 至 count，排除相邻封装独有的脚位'
const logicHint='logic (string) 只写逻辑门英文大写缩写，去掉 Positive、输入数量等修饰词'
const driveHint='drive (string) 判断输出级结构。分别检查 VOH/IOH 主动输出高电平能力、VOL/IOL 主动输出低电平能力。用小写英文连字符术语，勿写电流值或工艺'
const task=`只读原厂手册 [页:行]，输出六个顶层字段。缺证据填 null。禁止抄通用测试图和应用举例。
${pinHint}
minV, maxV (number) 只取 Recommended Operating Conditions 下 Supply voltage 的最小值和最大值，单位 V。禁用绝对最大值。
nf (number) 取单电源单个 bypass capacitor 建议值，µF 乘 1000 换成 nF。数字不附单位。
${logicHint}
${driveHint}
只返回 {"pins":{"脚号":"脚名"},"minV":number,"maxV":number,"nf":number,"logic":string,"drive":string} 对应 JSON。`

export async function readEvidence(source:OfficialSource,provider:LlmProvider,onIssue?:(issue:JsonIssue)=>void,
  extract:(pdf:Buffer,format:Format)=>Page[]=extractPages):Promise<Gate<Evidence>>{
  const {pdf,sha256,identity,family,order}=source
  const {code,count}=order
  if(!validQuery({...identity,family})||!code||!/^[A-Z0-9]+$/.test(code)||!count||!matchesPackage(identity.package,order))
    return reject('PART_MISMATCH','/order','research','缺少可核对的订货身份、封装码或脚数')
  if(!Buffer.isBuffer(pdf)||pdf.length>25*1024*1024||!pdf.subarray(0,5).equals(Buffer.from('%PDF-'))||
    !pdf.subarray(-1024).includes('%%EOF')||createHash('sha256').update(pdf).digest('hex')!==sha256)
    return reject('SOURCE_UNVERIFIED','/pdf','research','PDF 或文件摘要无效')

  let views:ReturnType<typeof review>[]
  try{
    views=(['plain','layout'] as const).map(format=>review(extract(pdf,format),family))
    if(views[0].pages.length!==views[1].pages.length)throw Error()
  }catch{return reject('EXTRACTION_FAILED','/pdf','operator','请核对手册身份、篇幅及本机 PDF 提取环境')}

  // Each view gets a fresh conversation. Never include the user goal or another reading.
  const readings:Reading[]=[],proof:Coordinate[][]=[]
  for(const [i,{pages,rows}] of views.entries()){
    const prompt=(i?'根据保留排版的表格独立复核。':'从普通文本逐项提取。')+task
    try{
      const result=await askJson(provider,prompt,{mpn:identity.mpn,package:identity.package,code,count,rows},raw=>{
        const reading=raw as Reading
        if(reading?.pins&&typeof reading.pins==='object'&&!Array.isArray(reading.pins)){
          const pins=reading.pins as Record<string,string>,keys=Object.keys(pins)
          if(keys.length!==count||keys.some((k,i)=>k!==String(i+1)))throw Error(pinHint)
          reading.pins=keys.map(k=>pins[k])
        }
        if(!Array.isArray(reading?.pins)||reading.pins.length!==count||reading.pins.some(p=>typeof p!=='string'||!/^[A-Z0-9]+$/.test(p)))throw Error(pinHint)
        if(!Number.isFinite(reading.nf))throw Error('nf 必须是旁路电容换算到 nF 的数字')
        if(![reading.minV,reading.maxV].every(Number.isFinite))throw Error('minV 和 maxV 必须是推荐工作区间的 V 数字')
        if(typeof reading.logic!=='string'||!/^[A-Z]+$/.test(reading.logic))throw Error(logicHint)
        if(typeof reading.drive!=='string'||!/^([a-z]+-)+[a-z]+$/.test(reading.drive))throw Error(driveHint)
        try{
          const {pins,voltage,bypass,fn,high,low}=locateProof(reading,pages,code)
          const points=[...pins,voltage,bypass,fn,high,low].map(({page,line})=>({page,line}))
          return {reading,points}
        }catch(e){
          if(e instanceof Error&&/^(?:conflicting pin |missing pin column|incomplete pin table)/.test(e.message))throw Error(pinHint)
          if(e instanceof Error&&/^conflicting gate functions/.test(e.message))throw Error(logicHint)
          if(reading.drive!=='push-pull')throw Error(driveHint)
          throw Error('请核对六字段、物理脚序、推荐供电范围、旁路单位和门功能及输出类型')
        }
      },onIssue)
      readings.push(result.reading)
      proof.push(result.points)
    }catch(e){
      const path='/reading/'+i
      if(e instanceof ModelFailure){
        const safe=/^(?:(?:CALL|HTTP|TOKEN)_BUDGET|HTTP_\d{3}|USAGE_MISSING|TRANSPORT|TIMEOUT|REFUSED|INVALID_(?:RESPONSE|MODEL))$/
        return reject(safe.test(e.message)?e.message:'MODEL_FAILED',path,'operator','模型调用失败')
      }
      return reject('READING_UNVERIFIED',path,'research','读数未通过手册全文验证')
    }
  }
  try{return {ok:true,warnings:[],value:{reading:compareReadings(readings[0],readings[1]),proof}}}
  catch{return reject('READING_CONFLICT','/reading','research','普通文本和排版文本的独立读数冲突')}
}
