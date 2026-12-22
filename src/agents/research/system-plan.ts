import type {LlmProvider} from '../../agent/types.ts'
import {ModelFailure} from '../model-session.ts'
import {askJson,type JsonIssue} from '../open-design.ts'
import {exact,orderIssues,reject,type Gate} from './fact.ts'
import {compileSystem,systemSpecs,type SystemRequest} from './system-compile.ts'
import {selectSensor,systemLibrary} from './system-library.ts'

type Locks=Pick<SystemRequest,'pullupOhm'|'bootOhm'>
export type SystemConditions=Omit<SystemRequest,keyof Locks>&Partial<Locks>
type Input={goal:string,conditions:SystemConditions,documents:Parameters<typeof systemSpecs>[1],requirePcb?:true}
type Instance=Exclude<SystemRequest['mode']['i2c'],'auto'>
type Selection={modules:string[],i2c:Instance}
type Resistance={ohm:number,tolerancePct:number,source:'E24'|'user',reason:string}
export type SystemPlan=Extract<ReturnType<typeof compileSystem>,{ok:true}>['value'] & {
  request:SystemRequest,decision:Selection & {i2cSource:'user'|'model',pullup:Resistance,boot:Resistance,
    riseNs:number,riseLimitNs:number,loadMa:number,remainingMa:number}
}

// This compiler has one reviewed acquisition path. Unrecognised requirements must survive as a blocker.
function scope(goal:string,q:SystemConditions,requirePcb?:true):Gate<SystemRequest['mode']['i2c']>{
  const gap=(detail:string)=>reject('INSUFFICIENT_BASIS','/goal','user',detail)
  const text=typeof goal==='string'&&goal.length<=500?goal.normalize('NFKC').toUpperCase():''
  if(!/温湿度|温度[和与、及]湿度/.test(text)||!/采集|采样|检测|监测|测量|传感/.test(text))
    return gap('请明确是否需要单路温湿度采集')
  const selected=selectSensor(requirePcb)
  const locks=text.match(/SHT[A-Z0-9-]+/g)??[]
  if(locks.some(mpn=>mpn!==selected.mpn))return gap('指定型号与当前已审核的订货号或封装约束不符，不能自动替换')
  const rest=text.replaceAll(selected.mpn,'').replace(/3V3|\d+(?:\.\d+)?\s*(?:MV|V|KHZ|HZ)/g,v=>{
    if(v.endsWith('HZ'))return parseFloat(v)*(v.endsWith('KHZ')?1000:1)===q.mode?.i2cHz?'':'?'
    const mv=v==='3V3'?3300:parseFloat(v)*(v.endsWith('MV')?1:1000)
    return mv>=q.supply?.minMv&&mv<=q.supply?.maxMv?'':'?'
  }).replace(/\s+/g,'')
  if(rest.includes('?'))return gap('请核对需求中的供电电压及总线速率与已确认条件')
  if(/外[部接]时钟|内部(?:电源|供电)/.test(rest))return gap('已审核条件为内部时钟和外部单电源')
  const instances=new Set(rest.match(/I2C[12]/g)),instance=[...instances][0] as Instance|undefined
  if(instances.size>1||instance&&q.mode?.i2c!=='auto'&&q.mode?.i2c!==instance)return gap('只支持一个无冲突的采集总线实例')
  const words=rest.replace(/温湿度|温度[和与、及]湿度|采集|采样|检测|监测|测量|传感器|传感|环境|低压|实验|电路板|电路|小板|模块|板|系统|单片机|主控|MCU|单路|外部|外接|外供|稳定|单电源|电源|供电|输入|供给|电压|直流|排针|调试|复位|接口|总线|通信|通讯|内部|时钟|启动|从|I2C[12]?|SWD|HSI|FLASH|请|帮我|设计|制作|做|一块|一款|一个|需要|实现|采用|使用|支持|保留|预留|带有|带|具备|提供|通过|进行|用于|用|要求|的|和|与|及|并|[、,。;:()]/g,'')
  if(words)return gap('存在尚未核实的附加要求，仅支持外部单电源、温湿度采集、SWD 调试和复位')
  return {ok:true,value:instance??q.mode?.i2c,warnings:[]}
}

const e24=[10,11,12,13,15,16,18,20,22,24,27,30,33,36,39,43,47,51,56,62,68,75,82,91]
const series=[10,100,1000].flatMap(scale=>e24.map(n=>n*scale))
const rise=(r:number,pf:number,pct:number)=>0.8473*(r*(1+pct/100))*pf/1000
// Preselect at the 1% library search ceiling. checkSystemPower checks the actual parts independently.
function choose(q:SystemConditions):Gate<Locks>{
  const {maxMv,limitMa}=q.supply,{busCapPf}=q.mode
  const fail=(message:string)=>reject('ELECTRICAL','/conditions','user',message)
  if(busCapPf>400)return fail('标准模式总线负载超过 400 pF')
  // Experimental bias target only. This is not a manufacturer threshold for the boot pin.
  const bootOhm=q.bootOhm??series.filter(r=>q.supply.minMv/(1.01*r)>=0.3).at(-1)!
  const load=q.controllerMa+q.debug.loadMa+0.5+maxMv/(bootOhm*0.99)
  const candidates=(q.pullupOhm===undefined?series:[q.pullupOhm]).filter(r=>{
    const min=r*0.99
    return min>390&&(maxMv-400)/min<=8&&rise(r,busCapPf,1)<=1000
  })
  if(!candidates.length)return fail('上拉阻值不满足 1% 容差下的灌电流或 1000 ns 上升时间限制')
  const score=(r:number)=>Math.abs(rise(r,busCapPf,1)-400)
  const pullupOhm=candidates.sort((a,b)=>score(a)-score(b)).find(r=>{
    const current=2*maxMv/(r*0.99)
    return load+current<=limitMa&&q.controllerMa+current<150
  })
  if(!pullupOhm)return fail('主控、传感器、调试负载和电阻的最坏电流超出供电或回流预算')
  return {ok:true,value:{pullupOhm,bootOhm},warnings:[]}
}

const modules=['control','temperature-humidity','external-power','debug','reset']
const prompt='选择完成任务所需的所有功能和接口，注意控制端、电源与每个调试接口都要单列。'+
  '仅返回 JSON {"modules":["标签1","标签2","..."],"i2c":"实例"}。从 capabilities 和 instances 中选。'+
  '无法满足时只返回 {"unsupported":true}。'

/** The provider sees functional capabilities only. All physical checks use host documents and a single library session. */
export async function planSystem(input:Input,provider:LlmProvider,onIssue?:(issue:JsonIssue)=>void,
  lookup=systemLibrary):Promise<Gate<SystemPlan>>{
  if(!exact(input,input?.requirePcb===true?'goal,conditions,documents,requirePcb':'goal,conditions,documents')||!input.conditions?.mode||!input.conditions.supply)
    return reject('INPUT_INVALID','/conditions','user','请提供需求、工作条件和两份已核实的资料')
  const {goal,documents,requirePcb}=input,q=structuredClone(input.conditions)
  const scopeResult=scope(goal,q,requirePcb)
  if(!scopeResult.ok)return scopeResult
  const checked=systemSpecs({pullupOhm:series[0],bootOhm:series[0],...q},documents,requirePcb)
  if(!checked.ok)return checked
  const selected=choose(q)
  if(!selected.ok)return selected
  const i2c=scopeResult.value,instances=i2c==='auto'?['I2C1','I2C2']:[i2c]
  const mode={...q.mode,i2c},request={...q,mode,...selected.value}
  const specs=systemSpecs(request,documents,requirePcb)
  if(!specs.ok)return specs
  let choice:Selection|null
  try{
    choice=await askJson(provider,prompt,{goal,capabilities:modules,instances,mode,supply:q.supply},raw=>{
      if(exact(raw,'unsupported')&&raw.unsupported===true)return null
      if(exact(raw,'modules,i2c')&&Array.isArray(raw.modules)){
        const chosen=raw.modules,missing=modules.filter(m=>!chosen.includes(m))
        if(missing.length)throw Error('功能依赖缺少 '+missing.join('、'))
      }
      if(!exact(raw,'modules,i2c')||!Array.isArray(raw.modules)||raw.modules.length!==modules.length||
        new Set(raw.modules).size!==modules.length||raw.modules.some(m=>!modules.includes(m))||
        typeof raw.i2c!=='string'||!instances.includes(raw.i2c))
        throw Error('请核对必需功能的完整性和可用实例，严格按指定字段输出。')
      return {modules:[...modules],i2c:raw.i2c as Instance}
    },onIssue)
  }catch(e){
    if(e instanceof ModelFailure)return reject(e.message,'/modules','operator','模型请求未完成')
    return reject('PLAN_INVALID','/modules','proposal','模型未给出完整可用的功能和外设选择')
  }
  if(!choice)return reject('INSUFFICIENT_BASIS','/modules','research','模型判断现有模块无法满足全部需求，请核对工作条件和附加功能')
  const library=await lookup(specs.value)
  if(!library.ok)return library
  const result=compileSystem({request,documents,library:library.value,...(requirePcb?{requirePcb}:{})},i2c==='auto'?choice.i2c:undefined)
  if(!result.ok)return result
  const resistor=(key:keyof Locks,reason:string):Resistance=>{
    const ohm=request[key],locked=q[key]!==undefined
    const rating=library.value.flatMap(d=>'rating' in d&&d.rating.kind==='resistor'&&d.rating.ohm===ohm?[d.rating]:[])[0]
    return {ohm,tolerancePct:rating.tolerancePct,source:locked?'user':'E24',reason:locked?'用户锁定，已核验实物参数':reason}
  }
  const pullup=resistor('pullupOhm','1% 容差下满足电流与时序预算，E24 中优先接近 400 ns，按实物容差复算')
  const boot=resistor('bootOhm','按最低电源电压与 1% 容差选取满足 0.3 mA 全压偏置目标的最大 E24 阻值，启动电平仍需实测')
  const {loadMa,remainingMa}=result.value.power.budget.rails[0]
  return {ok:true,warnings:orderIssues([...library.warnings,...result.warnings]),value:{...result.value,
    request:{...request,mode:{...mode,i2c:choice.i2c}},decision:{...choice,i2cSource:i2c==='auto'?'model':'user',
      pullup,boot,riseNs:rise(pullup.ohm,mode.busCapPf,pullup.tolerancePct),riseLimitNs:1000,loadMa,remainingMa}}}
}
