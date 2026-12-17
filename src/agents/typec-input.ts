import { isDeepStrictEqual } from 'node:util';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {compilePower} from './power-contract.ts';
import {powerPlan} from '../design/recipes/power-plan.ts';
import type { LlmProvider } from '../agent/types.ts';
import { acceptanceModelId, resolveProvider } from './key-source.ts';

import {supported,regulatorBudget,validateDraft} from './typec-spec.ts';
export {regulatorBudget,validateDraft};

export async function extract(goal:string, provider:LlmProvider, stats={calls:0, failures:[] as string[]}) {
  const {indicator,filterCap,load,aux} = supported(goal);
  const prompt = '只提取用户明示需求为严格 JSON 对象，无 Markdown。字段 task (USB-C 受电为 usb_c_power_sink)，'+
    'voltageMv (毫伏整数)，output (双针排针为 header_2p)，dataTransfer 和 powerDelivery (布尔)，'+
    (load?'voltageMv 为 USB 输入伏数乘 1000，regulatedMv 为稳压输出伏数乘 1000，currentMa 为负载毫安整数。三项均必填，禁止带单位，禁止将输出填到输入字段。2P 排针对应 header_2p，取电板对应 usb_c_power_sink，':'')+
    (aux?'auxMa 是另加的 5V 排针负载毫安整数，currentMa 仅指 3.3V 负载，两路需分别填写。':'')+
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
      return {draft,spec,plan:powerPlan(spec),...(load?{regulatorBudget:regulatorBudget(load)}:{})};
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
  if(data.workflow==='power/v1' || data.contract!==undefined) {
    const evidence=compilePower(data.contract,data.prior).evidence;
    if(data.workflow!=='power/v1' || !Object.entries(evidence).every(([key,v])=>isDeepStrictEqual(data[key],v)))
      throw Error('Invalid structured evidence');
  }
  const spec = validateDraft(data.goal,data.draft);
  if (spec.regulatedMv && !isDeepStrictEqual(data.regulatorBudget,regulatorBudget(spec.currentMa.value!)))
    throw Error('Invalid regulator budget');
  if (data.taskId!==taskId || !isDeepStrictEqual(spec,data.spec)) throw Error('Invalid requirement evidence');
  return spec;
}
