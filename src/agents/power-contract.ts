import {powerPlan} from '../design/recipes/power-plan.ts';
import {regulatorBudget,validateDraft} from './typec-spec.ts';

type Features={indicator:boolean;filterCap:boolean};
function fields(value:unknown,keys:string[]) {
  if(!value || typeof value!=='object' || Array.isArray(value) ||
     Object.keys(value).some(k=>!keys.includes(k))) throw Error('INVALID_INPUT: 未识别的工程字段');
  return value as Record<string,unknown>;
}
function magnitude(v:unknown,key:string) {
  if(typeof v!=='number' || !Number.isSafeInteger(v) || v<=0)
    throw Error('CONFIRM_REQUIRED: '+key+' 需要正整数');
  return v;
}

// The electrical budget is independent of the available board recipes.
export function checkLoads(input:unknown) {
  const r=fields(input,['version','connector','inputMv','sourceMa','data','pd','outputs','indicator','filterCap']);
  if(r.version!==1 || typeof r.connector!=='string' || !r.connector.trim() ||
      typeof r.data!=='boolean' || typeof r.pd!=='boolean' ||
      [r.indicator,r.filterCap].some(v=>v!==undefined && typeof v!=='boolean'))
    throw Error('INVALID_INPUT: 需明确版本、接口、数据、PD 与布尔选项');
  const inputMv=magnitude(r.inputMv,'inputMv'),sourceMa=magnitude(r.sourceMa,'sourceMa');
  if(!Array.isArray(r.outputs)||!r.outputs.length) throw Error('CONFIRM_REQUIRED: outputs');
  const outputs=r.outputs.map((row,i)=>{
    const o=fields(row,['port','mv','ma']);
    if(typeof o.port!=='string'||!/^P[1-9]\d*$/.test(o.port)) throw Error('INVALID_INPUT: port');
    return {port:o.port,mv:magnitude(o.mv,'端口 '+i+' mv'),ma:magnitude(o.ma,'端口 '+i+' ma')};
  });
  if(new Set(outputs.map(o=>o.port)).size!==outputs.length) throw Error('INVALID_INPUT: 输出端口重复');
  const demandUw=outputs.reduce((sum,o)=>sum+o.mv*o.ma,0),availableUw=inputMv*sourceMa;
  if(!Number.isSafeInteger(demandUw)||!Number.isSafeInteger(availableUw)||demandUw>availableUw)
    throw Error('POWER_BUDGET: 输出功率超过输入预算或超出计算范围');
  return {inputMv,sourceMa,outputs,availableUw,demandUw,connector:r.connector,data:r.data,pd:r.pd,
    indicator:r.indicator as boolean|undefined,filterCap:r.filterCap as boolean|undefined};
}

export function compilePower(input:unknown,prior?:Features) {
  if(prior!==undefined) {
    fields(prior,['indicator','filterCap']);
    if(typeof prior.indicator!=='boolean'||typeof prior.filterCap!=='boolean') throw Error('Invalid module knowledge');
  }
  const r=checkLoads(input);
  const primary=r.outputs.find(o=>o.port==='P1'),aux=r.outputs.find(o=>o.port==='P2');
  if(r.connector!=='usb-c'||r.inputMv!==5000||r.data||r.pd||!primary||![3300,5000].includes(primary.mv)||
     r.outputs.length>2 || (r.outputs.length===2 && (!aux||aux.mv!==5000||primary.mv!==3300)))
    throw Error('UNSUPPORTED: 电气预算已检查，当前没有匹配的工程配方');
  const indicator=r.indicator??prior?.indicator??false;
  const filterCap=r.filterCap??prior?.filterCap??false;
  const regulated=primary.mv===3300;
  const totalMa=primary.ma+(aux?.ma??0)+(indicator?4:0);
  if(totalMa>Math.min(100,r.sourceMa)) throw Error('POWER_BUDGET: 超过来源或参考板电流预算');
  const goal='设计一块USB-C 5V取电板，'+(indicator?'增加一个电源指示灯，':'')+
    (filterCap?'增加一个滤波电容，':'')+(regulated?'3.3V稳压输出，负载'+primary.ma+'mA，':'')+
    (aux?'另加5V输出负载'+aux.ma+'mA，':'')+'2P排针输出，无需数据和PD。';
  const draft={task:'usb_c_power_sink',voltageMv:5000,output:'header_2p',dataTransfer:false,powerDelivery:false,
    preferences:[],...(regulated?{regulatedMv:3300,currentMa:primary.ma}:{}),...(aux?{auxMa:aux.ma}:{}),
    ...(indicator?{indicator:true}:{}),...(filterCap?{filterCap:true}:{})};
  const spec=validateDraft(goal,draft);
  const plan={...powerPlan(spec),totalMa};
  return {status:'ready',...plan,remainingMa:Math.min(100,r.sourceMa)-totalMa,
    evidence:{goal,draft,spec,plan,contract:input,prior,...(regulated?{regulatorBudget:regulatorBudget(primary.ma)}:{})}};
}
