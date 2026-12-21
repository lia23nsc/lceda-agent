import {sheetCapacity,askJson,parsePlan,validateWiring,type PinMap,type DesignPlan} from './open-design.ts';
import type {LlmProvider} from '../agent/types.ts';
import {reviewedSuccessfully} from '../agent/workflow-state.ts';
import {checkF103,checkF103Pins} from './f103.ts';
import {sensor,sensorUnused} from './sht40.ts';

type Call=(stage:string,tool:string,input:Record<string,unknown>)=>Promise<Record<string,any>>;
type Device={lcsc:string;name:string};
// Conservative work area for the standard landscape sheet, above the title block.
function sheetPositions(parts:DesignPlan['parts']){
  if(parts.length>sheetCapacity)throw Error('单页可用区域不足，请先拆分功能模块');
  const cols=Math.min(5,Math.ceil(Math.sqrt(parts.length*1.25)));
  const rows=Math.ceil(parts.length/cols);
  const points=parts.map((_,i)=>{
    const row=Math.floor(i/cols),width=Math.min(cols,parts.length-row*cols);
    return {x:570+(i%cols-(width-1)/2)*220,y:430+((rows-1)/2-row)*160};
  });
  // Give the first IC the most central slot without changing placement order.
  const chip=parts.findIndex(p=>/^U\d/.test(p.ref));
  if(chip>=0){
    const distance=(p:{x:number,y:number})=>Math.hypot(p.x-570,p.y-430);
    const center=points.reduce((best,p,i)=>distance(p)<distance(points[best]!)?i:best,0);
    [points[chip],points[center]]=[points[center]!,points[chip]!];
  }
  return points;
}

export async function schematic(goal:string,design:DesignPlan,provider:LlmProvider,call:Call,wiring?:unknown){
  const {parts,questions}=parsePlan(design);
  if(questions.length)throw Error('需求尚未确认');
  const positions=sheetPositions(parts);
  const selected=new Map<string,Device>();
  for(const {query,purpose} of parts){
    if(selected.has(query))continue;
    const {devices}=await call('SEARCH','eda_search',{keyword:query,limit:8});
    const model=query.match(/STM32[A-Z0-9]{6,}/i)?.[0]?.toUpperCase();
    const choices:Device[]=devices.filter((d:Device)=>/^C\d+$/.test(d.lcsc)&&d.name&&
      (!model||d.name.toUpperCase()===model)&&(!/^C\d+$/.test(query)||d.lcsc===query))
      .map(({lcsc,name}:Device)=>({lcsc,name}));
    if(!choices.length)throw Error('官方库无匹配器件 '+query);
    const exact=choices.find(d=>d.name===query||d.lcsc===query);
    selected.set(query,exact??await askJson(provider,'从候选中选择符合规格的一项，返回 {"lcsc":"候选编号"}，不确定返回空字符串。',{query,purpose,choices},v=>{
      const d=choices.find(c=>c.lcsc===(v as Device)?.lcsc);
      if(!d)throw Error('未确认候选 '+query);
      return d;
    }));
  }
  const names=Object.fromEntries([...selected.values()].map(d=>[d.lcsc,d.name]));
  const codes=[...new Set([...selected.values()].map(d=>d.lcsc))];
  for(let i=0;i<codes.length;i+=12){
    const lcscs=codes.slice(i,i+12);
    const r=await call('FOOTPRINT','eda_check_footprint',{lcscs,names});
    if(!lcscs.every(c=>r.usable?.includes(c)))throw Error('封装未通过核对');
  }
  const pins:PinMap[]=[],placed=[],isolated:string[]=[];
  for(const [i,{query,ref}] of parts.entries()){
    const {lcsc,name}=selected.get(query)!;
    const r=await call('PLACE','eda_place',{lcsc,selectedName:name,designator:ref,...positions[i]});
    if(!r.componentId||r.lcsc!==lcsc||r.deviceName!==name||r.designator!==ref||!r.pins?.length)throw Error('放置不符 '+ref);
    if(r.placement){
      const expected=positions[i]!;
      if(r.placement.x!==expected.x||r.placement.y!==expected.y)throw Error('放置偏离规划位置 '+ref);
      for(const {at} of r.pins){
        if(!Array.isArray(at)||!Number.isFinite(at[0])||!Number.isFinite(at[1])||
          at[0]<60||at[0]>1090||at[1]<120||at[1]>760)throw Error('引脚越界或位置未知 '+ref);
      }
    }
    pins.push({ref,pins:r.pins.map((p:{number:string;name:string})=>({number:String(p.number),name:p.name}))});
    if(name.toUpperCase()==='STM32F103C8T6')checkF103Pins(pins.at(-1)!.pins);
    if(name===sensor.model)isolated.push(...sensorUnused(pins.at(-1)!));
    placed.push({ref,code:lcsc,name});
  }
  if(isolated.length&&wiring&&typeof wiring==='object'&&'unused' in wiring&&Array.isArray(wiring.unused)){
    const unused=wiring.unused;
    wiring={...wiring,unused:[...unused,...isolated.filter(p=>!unused.includes(p))]};
  }
  const nets=wiring!==undefined?validateWiring(wiring,pins):await askJson(provider,'仅使用实际引脚编号生成连接。格式 {"nets":[{"name":"英文网络名","pins":["位号.编号","位号.编号"]}],"unused":[]}，每个引脚必须恰好出现一次，未用信号放 unused，电源地不可悬空。',{goal,design,placed,pins},v=>validateWiring(v,pins));
  for(const part of placed)if(part.name.toUpperCase()==='STM32F103C8T6'&&/SWD/i.test([goal,...design.modules].join(' '))&&/单电源/.test([goal,...design.modules].join(' ')))
    checkF103(part.ref,pins.find(p=>p.ref===part.ref)!.pins,nets);
  if(nets.some(n=>n.pins.some(p=>isolated.includes(p))))throw Error('禁止连接独立中心焊盘');
  const w=await call('WIRE','eda_wiring',{nets,documentWire:true,powerSymbols:false});
  if(w.wiringVerified!==true||w.issues?.length||w.unresolved?.length||w.singlePinNets?.length)throw Error('原理图网络核对未通过');
  const review=await call('SCH_REVIEW','eda_review',{scope:'sch'});
  if(!reviewedSuccessfully(review,'sch',parts.length))throw Error('原理图检查未通过，请复核工程');
  return {placed,nets,network:nets.map(n=>n.name),stage:'SCH_REVIEW'};
}
