import { isDeepStrictEqual } from 'node:util';
import type { SpecV1 } from '../agent/workflow-state.ts';

// MCP1700 DS20001826F. Reference estimates only, not a measured two-layer board.
export function regulatorBudget(loadMa:number) {
  if (!Number.isSafeInteger(loadMa) || loadMa<1 || loadMa>100)
    throw Error('UNSUPPORTED: 稳压参考板仅覆盖 1–100 mA');
  const inputMinMv=4750, inputMaxMv=5250, outputMv=3300, dropoutMv=350;
  const lossMw=(inputMaxMv-outputMv)*loadMa/1000;
  const ambientC=40, thetaJaFourLayer=212;
  const estimatedJunctionC=ambientC+lossMw*thetaJaFourLayer/1000;
  return {loadMa,inputMinMv,inputMaxMv,outputMv,dropoutMv,headroomMv:inputMinMv-outputMv-dropoutMv,
    nominalLossMw:(5000-outputMv)*loadMa/1000,lossMw,ambientC,thetaJaFourLayer,estimatedJunctionC};
}

// Reject unconsumed clauses, including negation, extra loads and part numbers.
export function supported(goal: string) {
  let rest = goal.replace(/\s/g,'');
  const auxiliary=/另加5V输出负载(\d+)mA/i.exec(rest);
  const aux=auxiliary?Number(auxiliary[1]):undefined;
  if(auxiliary) rest=rest.replace(auxiliary[0],'');
  else if(/另加5V输出/i.test(rest)) throw Error('CONFIRM_REQUIRED: 请提供第二路 5V 负载电流');
  const required = [/USB-?C|(?:USB)?Type-C/i, /5V/i, /取电板|受电板/, /(?:2P|两针|2针)排针/i,
    /(?:无需|不需要|不要)数据(?:传输)?(?:和|与|、|及)PD/i];
  for (const pattern of required) {
    if (!pattern.test(rest)) throw Error('CONFIRM_REQUIRED: USB-C 取电、5V、2P 排针及无数据和 PD 需明确');
    rest = rest.replace(pattern,'');
  }
  const outputPattern = /(?:并)?(?:提供|增加|转为|转)?3\.3V(?:LDO)?稳压输出/i;
  const regulated = outputPattern.test(rest);
  let load: number | undefined;
  if (regulated) {
    const match = /负载(?:电流)?(\d+)mA/i.exec(rest);
    if (!match) throw Error('CONFIRM_REQUIRED: 请明确 3.3V 输出负载电流（mA）');
    load = Number(match[1]);
    regulatorBudget(load);
    rest = rest.replace(outputPattern,'').replace(match[0],'');
  }
  const indicator = /(?:增加|加|带|含)(?:一个|一颗)?电源指示灯/.test(rest);
  if (indicator) rest = rest.replace(/(?:增加|加|带|含)(?:一个|一颗)?电源指示灯/,'');
  if(load && load+(indicator?4:0)>100) throw Error('UNSUPPORTED: 计入指示灯后超出参考板预算');
  const capPattern = /(?:增加|加|带|含)(?:一个|一颗)?滤波电容/;
  const filterCap = capPattern.test(rest);
  rest = rest.replace(capPattern,'');
  const preferences: SpecV1['preferences'] = [];
  if (rest.includes('紧凑')) preferences.push('compact');
  if (rest.includes('手焊')) preferences.push('hand_soldering');
  rest = rest.replace(/请|设计|做|一块|使用|通过|输出|引出|优先|紧凑|手焊|方便|[，。、,；]/g,'');
  if (rest) throw Error('UNSUPPORTED: 存在未覆盖的电路、料号或工艺约束');
  if(aux!==undefined && (!load || !Number.isSafeInteger(aux) || aux<=0 || load+aux+(indicator?4:0)>100))
    throw Error('UNSUPPORTED: 双路输出需同时声明稳压负载，含指示灯预留的总预算为 100 mA');
  return {preferences,indicator,filterCap,load,aux};
}

export function validateDraft(goal: string, draft: unknown): SpecV1 {
  const {preferences,indicator,filterCap,load,aux} = supported(goal);
  const expected = {task:'usb_c_power_sink', voltageMv:5000, output:'header_2p',
    ...(aux?{auxMa:aux}:{}),
    ...(load?{regulatedMv:3300,currentMa:load}:{}),
    dataTransfer:false, powerDelivery:false, preferences,...(filterCap?{filterCap:true}:{}),...(indicator?{indicator:true}:{})};
  if (!isDeepStrictEqual(draft, expected)) {
    const fields = Object.entries(expected).filter(([k,v])=>
      !isDeepStrictEqual((draft as Record<string,unknown> | null)?.[k],v)).map(([k])=>k);
    throw Error('INVALID_DRAFT: 请核对 '+(fields.join(',') || '多余字段')+'。允许字段仅有 '+Object.keys(expected).join(','));
  }
  return {version:1, task:'usb_c_power_sink', lockedParts:{}, preferences,
    ...(filterCap?{filterCap:{value:true as const,source:"user" as const}}:{}),
    ...(indicator?{indicator:{value:true as const,source:"user" as const}}:{}),
    ...(aux?{auxMa:{value:aux,source:"user" as const}}:{}),
    ...(load?{regulatedMv:{value:3300 as const,source:'user' as const}}:{}),
    voltageMv:{value:5000,source:'user'}, currentMa:load?{value:load,source:'user'}:{value:null,source:'unknown'},
    output:{value:'header_2p',source:'user'}, dataTransfer:{value:false,source:'user'},
    powerDelivery:{value:false,source:'user'}};
}
