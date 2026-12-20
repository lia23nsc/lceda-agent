import {catalog,generateChecked,type Component} from './circuit.ts';
import {parsePlan,validateWiring} from './open-design.ts';
import type {LlmProvider} from '../agent/types.ts';

export type BusLimits={volts:number;capPf:number;riseNs:number;sinkMa:number;lowV:number};
export type DeviceFacts={model:string;labels:Record<number,string>;minV:number;maxV:number;bypassNF:number};
const ohms:Record<string,number>={'2k':2000,'4.7k':4700,'10k':10000};
const nf:Record<string,number>={'10nF':10,'100nF':100,'1uF':1000,'4.7uF':4700};
const choices:Record<string,string>={...catalog,'2k':'C22975','4.7k':'C23162'};
const order=['VCC','GND','SCL','SDA'];
function check(condition:unknown,message:string):asserts condition{
  if(!condition)throw Error(message);
}

// TI SLVA689, equations for the 30%-70% rise time of a single RC bus.
export function pullupRange({volts,capPf,riseNs,sinkMa,lowV}:BusLimits){
  check([volts,capPf,riseNs,sinkMa,lowV].every(n=>Number.isFinite(n)&&n>0)&&lowV<volts,'总线参数无效');
  const min=(volts-lowV)*1000/sinkMa,max=riseNs*1000/(0.8473*capPf);
  check(min<=max,'上拉范围为空，请降低负载或速率');
  return {min,max};
}

export function checkBus(parts:Component[],limits:BusLimits,k:DeviceFacts){
  check(limits.volts>=k.minV&&limits.volts<=k.maxV,'供电电压超出范围');
  const {min,max}=pullupRange(limits);
  check(Array.isArray(parts)&&parts.length>0&&parts.length<=32,'器件数量不合法');
  const refs=new Set<string>(), groups=new Map<string,string[]>(),loads=new Map<string,number>();
  let devices=0,ports=0,bypass=0;
  const roles:Record<string,string>={VDD:'VCC',VSS:'GND',GND:'GND',SCL:'SCL',SDA:'SDA'};
  for(const p of parts){
    check(p&&Object.keys(p).sort().join()==='pins,ref,spec'&&typeof p.ref==='string'&&
      /^[UJCR][1-9]\d*$/.test(p.ref)&&!refs.has(p.ref)&&typeof p.spec==='string'&&
      p.pins&&typeof p.pins==='object'&&!Array.isArray(p.pins),'器件格式或位号错误');
    const {ref,spec,pins}=p;
    refs.add(ref);
    const device=spec===k.model,port=spec==='HDR4';
    check(device||port||Object.hasOwn(nf,spec)||Object.hasOwn(ohms,spec),ref+' 规格不支持');
    check(ref.startsWith(device?'U':port?'J':Object.hasOwn(nf,spec)?'C':'R'),ref+' 位号类型不符');
    const size=device?Object.keys(k.labels).length:port?order.length:2;
    check(Object.keys(pins).length===size,ref+' 脚数不符');
    for(let i=1;i<=size;i++){
      const net=pins[i],key=ref+'.'+i;
      check(typeof net==='string'&&order.includes(net),key+' 网络无效');
      if(device)check(roles[k.labels[i]!]===net,key+' 与手册 '+k.labels[i]+' 不符');
      if(port)check(order[i-1]===net,key+' 不符合接口顺序');
      groups.set(net,[...(groups.get(net)??[]),key]);
    }
    if(device){devices++;continue}
    if(port){ports++;continue}
    const [a,b]=[pins[1]!,pins[2]!];
    const other=a==='VCC'?b:b==='VCC'?a:'';
    if(Object.hasOwn(nf,spec)){
      check(other==='GND',ref+' 旁路电容应跨接供电和地');
      if(nf[spec]===k.bypassNF)bypass++;
    }else{
      check(other==='SDA'||other==='SCL',ref+' 仅允许数据或时钟上拉');
      loads.set(other,(loads.get(other)??0)+1/ohms[spec]!);
    }
  }
  check(devices===1&&ports===1,'本接口要求一个传感器和一个四针端口');
  check(bypass>=devices,'缺少 '+k.bypassNF+'nF 电源旁路');
  for(const signal of ['SCL','SDA']){
    const r=1/(loads.get(signal)??0);
    check(r*0.99>=min&&r*1.01<=max,signal+' 缺少或不满足上拉范围 '+Math.ceil(min)+'–'+Math.floor(max)+' Ω，含 1% 公差');
  }
  const wiring={nets:[...groups].map(([name,pins])=>({name,pins})),unused:[] as string[]};
  validateWiring(wiring,parts.map(p=>({ref:p.ref,pins:Object.keys(p.pins).map(number=>({
    number,name:p.spec===k.model?k.labels[+number]!:number
  }))})));
  const design=parsePlan({title:k.model+' I2C',modules:[limits.volts+'V I2C'],questions:[],
    parts:parts.map(({ref,spec})=>({ref,query:spec===k.model?spec:choices[spec],purpose:spec}))});
  return {design,wiring};
}

export function planBus(goal:string,limits:BusLimits,k:DeviceFacts,provider:LlmProvider,record:(event:unknown)=>void){
  return generateChecked([
    {role:'system',content:'独立设计低压 I2C 模块。仅输出 JSON 对象 parts 数组。每项仅三个字段 ref 位号（U J C R 前缀），spec 从可选规格中选取，pins 为所有脚号到网络名的对象。网络名只用 VCC GND SCL SDA。自行确定器件数量、阻容值和连接，不生成工具指令。'},
    {role:'user',content:JSON.stringify({goal,limits,datasheet:k,available:[k.model,...Object.keys(choices).filter(x=>x!=='HDR2')]})}
  ],provider,record,v=>{
    check(v&&Object.keys(v).join()==='parts','只允许 parts');
    return checkBus((v as {parts:Component[]}).parts,limits,k);
  });
}
