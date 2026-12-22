import test from 'node:test';
import assert from 'node:assert/strict';
import type { LlmProvider } from '../src/agent/types.ts';
import { planDesign } from '../src/agents/open-design.ts';

const ready = {title:'信号转接',modules:['同序直通'],questions:[],parts:['J1','J2'].map(ref=>
  ({ref,query:'排针 1.27 mm 1x3',purpose:'信号接口'}))};
const pending = {title:'待确认',modules:[],parts:[],questions:['需要哪些接口？']};

function scripted(...replies:unknown[]) {
  const rounds:string[][]=[];
  const provider:LlmProvider = {id:'fixture', async complete(messages,tools){
    assert.deepEqual(tools,[]);
    rounds.push(messages.map(m=>m.content));
    return {content:JSON.stringify(replies.shift()), finishReason:'stop', toolCalls:[]};
  }};
  return {provider,rounds};
}

test('同一规划提示覆盖确认和逐件设计，不预置型号或答案',async()=>{
  const goal='设计 1.27 mm 3P 信号转接板';
  const {provider,rounds}=scripted(ready);
  assert.deepEqual(await planDesign(goal,provider),ready);
  const [system,input]=rounds[0]!;
  assert.equal(input,JSON.stringify(goal));
  const clarification=scripted(pending);
  await planDesign('需要一块低压采集板，接口未定',clarification.provider);
  assert.equal(clarification.rounds[0]![0],system);
  for(const key of ['title','modules','parts','questions','ref','query','purpose']) assert.ok(system!.includes(key));
  assert.match(system!,/逐个|逐件|每件/);
  assert.doesNotMatch(system!,/\d\.\d+|\d\s*(?:mm|mA|P)\b|排针|稳压板|STM32|C\d{4,}/);
});

test('纠正指出遗漏的器件规格字段，原始补答保留，预算仍为两次',async()=>{
  const goal='两只 1.27 mm 3P 排针，无其他元件\n待答问题1：需要 STM32F103C8T6 吗？\n补充：不要';
  const extra={...ready,parts:[...ready.parts,{ref:'D1',query:'LED 0805',purpose:'指示'}]};
  const {provider,rounds}=scripted(extra,ready);
  assert.deepEqual(await planDesign(goal,provider),ready);
  assert.equal(rounds.length,2);
  assert.match(rounds[0]![0]!,/待答问题/);
  assert.equal(rounds[1]![1],JSON.stringify(goal));
  const feedback=rounds[1]!.at(-1)!;
  assert.match(feedback,/parts.*3.*query/);
  assert.doesNotMatch(feedback,/STM32|0805|2\.54|2P/);
});

test('问题数组校验失败给出明确空数组格式，不能复述错误提案或虚构参数',async()=>{
  const {provider,rounds}=scripted({...ready,questions:['']},ready);
  assert.deepEqual(await planDesign('设计低压信号转接板',provider),ready);
  const feedback=rounds[1]!.at(-1)!;
  assert.match(feedback,/questions.*\[\]/);
  assert.doesNotMatch(feedback,/1\.27|3P/);
});

test('缺少板间映射零请求，补充信息仍有关键缺项只提问',async()=>{
  const {provider,rounds}=scripted(pending);
  const q=await planDesign('为已有开发板制作扩展底板',provider);
  assert.ok(q.questions.length);
  assert.equal(rounds.length,0);
  assert.deepEqual(await planDesign('设计低压采集板，传感器接口未定',provider),pending);
  assert.equal(rounds.length,1);
});
