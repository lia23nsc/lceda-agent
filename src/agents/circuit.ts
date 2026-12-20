import type {LlmMessage,LlmProvider} from '../agent/types.ts';
import {parsePlan,validateWiring} from './open-design.ts';
import type {HardwareKnowledge} from './f103.ts';

export const catalog:Readonly<Record<string,string>>={
  HDR2:'2.54-1*2',HDR4:'2.54-1*4','10k':'C25804','100nF':'C14663',
  '4.7uF':'C19666','1uF':'C15849','10nF':'C100042',
};
export type Component={ref:string;spec:string;pins:Record<string,string>};
function requireRule(ok:unknown,message:string):asserts ok{
  if(!ok)throw Error(message);
}
export function compileCircuit(raw:unknown,k:HardwareKnowledge){
  const parts=(raw as {parts:Component[]})?.parts;
  requireRule(Array.isArray(parts)&&Object.keys(raw as object).join()==='parts'&&parts.length<=32,'仅返回 parts 数组，最多32件');
  const groups=new Map<string,string[]>(),counts=new Map<string,number>();
  const unused:string[]=[];
  const refs=new Set<string>(),byRole=new Map<string,string[]>();
  for(const p of parts){
    requireRule(p&&Object.keys(p).sort().join()==='pins,ref,spec'&&typeof p.spec==='string'&&typeof p.ref==='string'&&
      /^[RCJU][1-9]\d*$/.test(p.ref)&&!refs.has(p.ref)&&p.pins&&typeof p.pins==='object'&&!Array.isArray(p.pins),'元件字段错误或位号重复');
    refs.add(p.ref);
    const {ref,spec,pins}=p;
    const chip=spec===k.model;
    requireRule(chip||Object.hasOwn(catalog,spec),ref+' 规格不支持 '+spec);
    const prefix=chip?'U':spec.startsWith('HDR')?'J':spec==='10k'?'R':'C';
    requireRule(ref.startsWith(prefix),ref+' 位号与器件类型不符');
    const signals=chip?k.connections:undefined;
    const size=chip?k.pinCount:spec==='HDR4'?4:2;
    for(const num of Object.keys(pins))requireRule(/^[1-9]\d*$/.test(num)&&+num<=size,ref+' 无效脚号 '+num);
    const pair:string[]=[];
    for(let i=1;i<=size;i++){
      const pin=ref+'.'+i,net=pins[i];
      if(signals&&!signals[i]){
        requireRule(net===undefined||net==='NC',pin+' 应未使用');
        unused.push(pin);continue;
      }
      if(signals)requireRule(net===signals[i],pin+' '+k.labels[i]+' 不能省略或接错，请将 pins 中的脚号 "'+i+'" 接至 '+signals[i]);
      requireRule(typeof net==='string'&&Object.values(k.connections).includes(net),pin+' 缺失或网络名无效');
      pair.push(net);
      const group=groups.get(net)??[];
      group.push(pin);groups.set(net,group);
    }
    const role=chip?spec:spec+':'+(prefix==='J'?pair:pair.sort()).join(',');
    counts.set(role,(counts.get(role)??0)+1);
    byRole.set(role,[...(byRole.get(role)??[]),ref]);
  }
  const errors:string[]=[];
  for(const [role,n] of Object.entries(k.roles)){
    if(counts.get(role)!==n)errors.push(role+' 需要 '+n+' 件，已有 '+(counts.get(role)??0));
  }
  for(const [role,ids] of byRole)if(!Object.hasOwn(k.roles,role)){
    const action=errors.length?'连接或规格不符，检查是否可用于缺项':'多余元件，请从 parts 数组删除，不要改接其他网络';
    errors.push(ids.join(',')+' '+role+' '+action);
  }
  requireRule(!errors.length,errors.join('；'));
  const wiring={nets:[...groups].map(([name,pins])=>({name,pins})),unused};
  validateWiring(wiring,parts.map(p=>({ref:p.ref,pins:Array.from({length:p.spec===k.model?k.pinCount:p.spec==='HDR4'?4:2},(_,i)=>({
    number:String(i+1),name:p.spec===k.model?k.labels[i+1]??'GPIO':String(i+1)
  }))})));
  const design=parsePlan({title:k.model+' 最小系统',modules:['3.3V 单电源 HSI SWD'],questions:[],
    parts:parts.map(p=>({ref:p.ref,query:p.spec===k.model?k.model:catalog[p.spec],purpose:p.spec+' '+[...new Set(Object.values(p.pins))].join('/')}))});
  return {design,wiring};
}

export async function generateCircuit(goal:string,k:HardwareKnowledge,provider:LlmProvider,record:(event:unknown)=>void){
  requireRule(goal.includes(k.model)&&goal.length<=2000,'型号不匹配');
  const messages:LlmMessage[]=[
    {role:'system',content:'你是原理图设计工程师。按用户需求独立设计，返回唯一 JSON 对象，只有 parts 数组。每件仅 ref 位号、spec 规格、pins 对象（脚号字符串映射到网络名）。不用的 MCU 脚省略。位号前缀 U J R C。只用这些可选规格 '+[k.model,...Object.keys(catalog)].join(' ')+'。网络名只能用 '+[...new Set(Object.values(k.connections))].join(' ')+'。不得添加工具指令或解释。无法满足需求时返回空数组。'},
    {role:'user',content:JSON.stringify({goal,device:k.model,pinout:k.labels,notes:k.notes})}
  ];
  return generateChecked(messages,provider,record,v=>compileCircuit(v,k));
}

export async function generateChecked<T>(messages:LlmMessage[],provider:LlmProvider,
  record:(event:unknown)=>void,compile:(raw:unknown)=>T){
  for(let attempt=1;attempt<=4;attempt++){
    const start=Date.now();
    const response=await provider.complete(messages,[]);
    const event={attempt,ms:Date.now()-start,response};
    let solution;
    try{
      requireRule(response.finishReason==='stop'&&!response.toolCalls.length,'输出中断或调用了工具');
      solution=compile(JSON.parse(response.content.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')));
    }catch(e){
      const issue=e instanceof SyntaxError?'JSON 格式错误':(e as Error).message.slice(0,600);
      record({...event,issue});
      if(attempt===4)throw Error('纠正预算耗尽 '+issue);
      messages.splice(2,2,{role:'assistant',content:response.content.slice(0,9000)},
        {role:'user',content:'仅修正以下规则冲突，保留正确部分并返回完整方案。'+issue});
      continue;
    }
    record({...event,accepted:true});
    return solution;
  }
  throw Error('未生成方案');
}
