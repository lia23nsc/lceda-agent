import {sheetCapacity,askJson,parsePlan,checkRequirements,validateWiring,type PinMap,type DesignPlan} from './open-design.ts';
import {acceptsDevice,designBrief} from './design-brief.ts';
import type {LlmProvider} from '../agent/types.ts';
import {reviewedSuccessfully} from '../agent/workflow-state.ts';
import {checkF103,checkF103Pins} from './f103.ts';
import {sensor,sensorUnused} from './sht40.ts';
import {sheetPositions} from './sheet-placement.ts';
import {sheetArea} from '../lceda/schematic-sheet.ts';
import {isDeepStrictEqual} from 'node:util';
import {bindPins,frozenIds,lockDesign,type VerifiedDesign} from './research/placed.ts';
export type {VerifiedDesign} from './research/placed.ts';

type Call=(stage:string,tool:string,input:Record<string,unknown>)=>Promise<Record<string,any>>;
type Device={lcsc:string;name:string};

export async function schematic(goal:string,design:DesignPlan,provider:LlmProvider,call:Call,wiring?:unknown,verified?:VerifiedDesign){
  const locked=verified===undefined?undefined:lockDesign(verified);
  if(locked){
    if(!isDeepStrictEqual(design,locked.compiled.plan)||wiring!==undefined&&!isDeepStrictEqual(wiring,locked.compiled.wiring))
      throw Error('设计或连线与核准方案不符');
    design=locked.compiled.plan;
  }
  const {parts,questions}=parsePlan(design);
  if(questions.length)throw Error('需求尚未确认');
  if(parts.length>sheetCapacity)throw Error('单页可用区域不足，请先拆分功能模块');
  const brief=designBrief(goal);
  checkRequirements(brief,design);
  if(locked)for(const {ref,query} of parts){
    const d=locked.library.get(ref)!;
    if(!acceptsDevice(brief,query,d.mpn,d.lcsc))throw Error('锁定器件与需求不符 '+ref);
  }
  const sheet=sheetArea((await call('SHEET','eda_inspect',{sheet:true})).frame);
  const positions=sheetPositions(parts,sheet);
  const selected=new Map<string,Device>();
  if(!locked)for(const {query,purpose} of parts){
    if(selected.has(query))continue;
    const {devices}=await call('SEARCH','eda_search',{keyword:query,limit:8});
    const model=query.match(/STM32[A-Z0-9]{6,}/i)?.[0]?.toUpperCase();
    const choices:Device[]=devices.filter((d:Device)=>/^C\d+$/.test(d.lcsc)&&d.name&&acceptsDevice(brief,query,d.name,d.lcsc)&&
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
  const ids=new Set<string>();
  for(const [i,{query,ref}] of parts.entries()){
    const d=locked?.library.get(ref);
    const {lcsc,name}=d?{lcsc:d.lcsc,name:d.mpn}:selected.get(query)!;
    const r=await call('PLACE','eda_place',{lcsc,selectedName:name,designator:ref,...positions[i],...(d?{frozen:frozenIds(d)}:{})});
    if(!r.componentId||r.lcsc!==lcsc||r.deviceName!==name||r.designator!==ref||!r.pins?.length)throw Error('放置不符 '+ref);
    if(d&&(!isDeepStrictEqual(r.frozen,frozenIds(d))||ids.has(r.componentId)))throw Error('放置库身份不符 '+ref);
    ids.add(r.componentId);
    const expected=positions[i]!;
    if(r.placement?.x!==expected.x||r.placement?.y!==expected.y)throw Error('放置坐标缺失或偏离规划位置 '+ref);
    for(const {at} of r.pins){
      if(!Array.isArray(at)||at.length!==2||!Number.isFinite(at[0])||!Number.isFinite(at[1])||
        at[0]<sheet.minX||at[0]>sheet.maxX||at[1]<sheet.minY||at[1]>sheet.maxY)throw Error('引脚越界或位置未知 '+ref);
    }
    const actual:PinMap['pins']=r.pins.map((p:{number:string;name:string})=>({number:String(p.number),name:p.name}));
    if(d&&(actual.length!==d.pins.length||!d.pins.every(p=>actual.some(q=>q.number===p.number&&q.name===p.name))))
      throw Error('放置引脚不符 '+ref);
    pins.push({ref,pins:actual});
    if(name.toUpperCase()==='STM32F103C8T6')checkF103Pins(pins.at(-1)!.pins);
    if(name===sensor.model)isolated.push(...sensorUnused(pins.at(-1)!));
    placed.push({ref,code:lcsc,name});
  }
  if(locked)wiring=bindPins(locked,pins);
  else if(isolated.length&&wiring&&typeof wiring==='object'&&'unused' in wiring&&Array.isArray(wiring.unused)){
    const unused=wiring.unused;
    wiring={...wiring,unused:[...unused,...isolated.filter(p=>!unused.includes(p))]};
  }
  const nets=wiring!==undefined?validateWiring(wiring,pins):await askJson(provider,'仅使用实际引脚编号生成连接。格式 {"nets":[{"name":"英文网络名","pins":["位号.编号","位号.编号"]}],"unused":[]}，每个引脚必须恰好出现一次，未用信号放 unused，电源地不可悬空。',{goal,design,placed,pins},v=>validateWiring(v,pins));
  for(const part of placed)if(part.name.toUpperCase()==='STM32F103C8T6'&&/SWD/i.test([goal,...design.modules].join(' '))&&/单电源/.test([goal,...design.modules].join(' ')))
    checkF103(part.ref,pins.find(p=>p.ref===part.ref)!.pins,nets);
  if(nets.some(n=>n.pins.some(p=>isolated.includes(p))))throw Error('禁止连接独立中心焊盘');
  const w=await call('WIRE','eda_wiring',{nets,documentWire:true,powerSymbols:false,sheet});
  if(w.wiringVerified!==true||w.issues?.length||w.unresolved?.length||w.singlePinNets?.length)throw Error('原理图网络核对未通过');
  if(w.sheetVerified!==true)throw Error('图框范围未核实，请检查器件、导线和文字');
  const review=await call('SCH_REVIEW','eda_review',{scope:'sch'});
  if(!reviewedSuccessfully(review,'sch',parts.length))throw Error('原理图检查未通过，请复核工程');
  return {placed,nets,network:nets.map(n=>n.name),stage:'SCH_REVIEW'};
}
