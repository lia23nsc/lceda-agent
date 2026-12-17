import { isDeepStrictEqual } from 'node:util';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SpecV1 } from '../agent/workflow-state.ts';
import type { LlmProvider } from '../agent/types.ts';
import { acceptanceModelId, resolveProvider } from './key-source.ts';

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
function supported(goal: string) {
  let rest = goal.replace(/\s/g,'');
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
  const capPattern = /(?:增加|加|带|含)(?:一个|一颗)?滤波电容/;
  const filterCap = capPattern.test(rest);
  rest = rest.replace(capPattern,'');
  const preferences: SpecV1['preferences'] = [];
  if (rest.includes('紧凑')) preferences.push('compact');
  if (rest.includes('手焊')) preferences.push('hand_soldering');
  rest = rest.replace(/请|设计|做|一块|使用|通过|输出|引出|优先|紧凑|手焊|方便|[，。、,；]/g,'');
  if (rest) throw Error('UNSUPPORTED: 存在未覆盖的电路、料号或工艺约束');
  return {preferences,indicator,filterCap,load};
}

export function validateDraft(goal: string, draft: unknown): SpecV1 {
  const {preferences,indicator,filterCap,load} = supported(goal);
  const expected = {task:'usb_c_power_sink', voltageMv:5000, output:'header_2p',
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
    ...(load?{regulatedMv:{value:3300 as const,source:'user' as const}}:{}),
    voltageMv:{value:5000,source:'user'}, currentMa:load?{value:load,source:'user'}:{value:null,source:'unknown'},
    output:{value:'header_2p',source:'user'}, dataTransfer:{value:false,source:'user'},
    powerDelivery:{value:false,source:'user'}};
}

export async function extract(goal:string, provider:LlmProvider, stats={calls:0, failures:[] as string[]}) {
  const {indicator,filterCap,load} = supported(goal);
  const prompt = '只提取用户明示需求为严格 JSON 对象，无 Markdown。字段 task (USB-C 受电为 usb_c_power_sink)，'+
    'voltageMv (毫伏整数)，output (双针排针为 header_2p)，dataTransfer 和 powerDelivery (布尔)，'+
    (load?'voltageMv 为 USB 输入伏数乘 1000，regulatedMv 为稳压输出伏数乘 1000，currentMa 为负载毫安整数。三项均必填，禁止带单位，禁止将输出填到输入字段。2P 排针对应 header_2p，取电板对应 usb_c_power_sink，':'')+
    (filterCap?'filterCap (明示滤波电容时为布尔 true，不新增参数字段)，':'')+
    (indicator?'indicator (明确要求电源指示灯时为布尔 true，仅此字段表示指示灯，不新增颜色和器件字段)，':'')+
    'preferences (紧凑 compact、手焊 hand_soldering，按此顺序组成数组，未提及则空数组)。其余未知值填 null。禁止增添字段或料号。';
  for (let attempt=0; attempt<2; attempt++) {
    stats.calls++;
    const previous=stats.failures.at(-1);
    const correction=attempt?'上次格式或内容错误，请重新核对原文。'+
      (previous?.startsWith('INVALID_DRAFT:')?previous:''):'';
    const response = await provider.complete([{role:'system',content:prompt+correction},
      {role:'user',content:goal}],[]);
    try {
      if (response.finishReason !== 'stop') throw Error('INCOMPLETE_RESPONSE');
      if (response.toolCalls.length) throw Error('UNEXPECTED_TOOL');
      const draft = JSON.parse(response.content);
      const spec=validateDraft(goal,draft);
      return {draft,spec,...(load?{regulatorBudget:regulatorBudget(load)}:{})};
    } catch (e) { stats.failures.push(e instanceof SyntaxError?'INVALID_JSON':(e as Error).message); }
  }
  throw Error('INVALID_DRAFT: correction budget exhausted');
}

export async function prepareInput(dir:string, goal:string, taskId:string) {
  const started = Date.now();
  const stats = {calls:0, http:0, promptTokens:0, completionTokens:0, usageReports:0, failures:[] as string[]};
  const env = process.env;
  const model = resolveProvider(env,undefined,async (url,init)=>{
    if (stats.http>=2) throw Error('HTTP_BUDGET');
    const body = JSON.parse(String(init?.body));
    if (model.provider.id.startsWith('qwen:')) body.enable_thinking = false;
    stats.http++;
    const res = await fetch(url,{...init,redirect:'error',body:JSON.stringify(body)});
    if (!res.ok) stats.failures.push('HTTP_'+res.status);
    const usage = (await res.clone().json().catch(()=>null))?.usage;
    if (usage) {
      stats.usageReports++;
      stats.promptTokens+=usage.prompt_tokens;
      stats.completionTokens+=usage.completion_tokens;
    }
    return res;
  });
  const report = {goal,taskId,workflow:'p4/v1',model:acceptanceModelId(model),
    mode:env.WISH_TOOL_MODE?.trim().toLowerCase() || 'native',thinking:model.provider.id.startsWith('qwen:')?'disabled':'provider-default',stats};
  mkdirSync(dir,{recursive:true});
  let result;
  try {
    result = await extract(goal,model.provider,stats);
    return result.spec;
  } catch (error) {
    const code = (error as Error).message.split(':')[0]!;
    stats.failures.push(['CONFIRM_REQUIRED','UNSUPPORTED','INVALID_DRAFT','HTTP_BUDGET'].includes(code) ? code : 'PROVIDER_ERROR');
    throw error;
  } finally {
    writeFileSync(join(dir,'requirements.json'),JSON.stringify({...report,...result,ms:Date.now()-started},null,2),{flag:'wx'});
  }
}

export function verifyProfile(data: {model:string;mode:string;goal:string;workflow:string;thinking:string;
  stats:{calls:number;http:number;usageReports:number;promptTokens:number;completionTokens:number}},
  model:string,mode:string,goal:string) {
  const s=data.stats;
  if (data.model!==model || data.mode!==mode || data.goal!==goal || data.workflow!=='p4/v1' ||
      data.thinking!==(model.startsWith('qwen:')?'disabled':'provider-default') ||
      ![1,2].includes(s.calls) || s.http!==s.calls || s.usageReports!==s.http ||
      ![s.promptTokens,s.completionTokens].every(n=>Number.isSafeInteger(n) && n>0))
    throw Error('Model profile or usage mismatch');
}

export function replayInput(dir:string, taskId:string) {
  const data = JSON.parse(readFileSync(join(dir,'requirements.json'),'utf8'));
  const spec = validateDraft(data.goal,data.draft);
  if (spec.regulatedMv && !isDeepStrictEqual(data.regulatorBudget,regulatorBudget(spec.currentMa.value!)))
    throw Error('Invalid regulator budget');
  if (data.taskId!==taskId || !isDeepStrictEqual(spec,data.spec)) throw Error('Invalid requirement evidence');
  return spec;
}
