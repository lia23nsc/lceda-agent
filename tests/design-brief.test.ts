import assert from 'node:assert/strict';
import test from 'node:test';
import type {LlmProvider} from '../src/agent/types.ts';
import {planDesign} from '../src/agents/open-design.ts';
import {schematic} from '../src/agents/open-schematic.ts';
import {designBrief} from '../src/agents/design-brief.ts';

const draft=(query:string)=>({title:'逻辑采集',modules:['电源和输入接口'],questions:[],parts:[
  {ref:'U1',query,purpose:'逻辑器件'},{ref:'J1',query:'HDR-4',purpose:'接口'}]});
function model(...replies:unknown[]){
  let calls=0;
  const provider:LlmProvider={id:'fixture',async complete(){
    return {content:JSON.stringify(replies[calls++]??replies[0]),toolCalls:[],finishReason:'stop'};
  }};
  return {provider,calls:()=>calls};
}

test('指定的订货型号和库编号必须精确匹配，不允许前缀、后缀或替代料',async()=>{
  for(const [lock,wrong] of [['AB1234','AB1234T'],['C123456','C1234567'],['STM32F103C8T6','STM32F103C8T6TR']] as const){
    const {provider,calls}=model(draft(wrong),draft(lock));
    const result=await planDesign('3.3 V 供电，指定型号 '+lock,provider);
    assert.deepEqual(result,draft(lock));
    assert.equal(calls(),2);
  }
});

test('补充可明确改料，追问中的料号和电压不算用户输入',async()=>{
  const goal='单电源 3.3V，指定型号 STM32F103C8T6\n待答问题1：改用 AB1234 或 5V 吗？\n补充：改用 XY7890，供电改为 1.8V';
  const {provider,calls}=model(draft('XY7890'));
  assert.deepEqual(await planDesign(goal,provider),draft('XY7890'));
  assert.equal(calls(),1);
});

test('供电冲突、层数冲突和禁止料与锁定料冲突时在模型前追问',async()=>{
  for(const goal of ['设计单电源板，供电 3.3V，供电 5V','主板要求 4 层，要求 6 层',
    '指定型号 AB1234，禁止使用 AB1234']){
    const {provider,calls}=model(draft('AB1234'));
    const plan=await planDesign(goal,provider);
    assert.equal(calls(),0);
    assert.ok(plan.questions.length);
    assert.deepEqual(plan.parts,[]);
  }
});

test('稳压板未提供输入、输出或电流时，模型给出完整清单仍需用户补充',async()=>{
  const {provider}=model(draft('AB1234'));
  const plan=await planDesign('低压稳压板，输入 5V，输出 3.3V。',provider);
  assert.match(plan.questions.join(''),/电流|负载/);
  assert.deepEqual(plan.parts,[]);
});

test('执行已有方案也要复核用户限制，未获确认时无工具调用',async()=>{
  const {provider,calls}=model(draft('AB1234'));
  for(const goal of ['指定型号 AB1234','禁用 XY9876','供电 5V，供电 1.8V','低压稳压板']){
    let invoked=0;
    await assert.rejects(schematic(goal,draft('XY9876'),provider,async()=>{invoked++;throw Error('unexpected')}));
    assert.equal(invoked,0);
  }
  assert.equal(calls(),0);
});

test('官方库没有精确锁定型号时不得请模型换料或写入工程',async()=>{
  const {provider,calls}=model({lcsc:'C10001'});
  const actions:string[]=[];
  await assert.rejects(schematic('指定型号 AB1234',draft('AB1234'),provider,async(stage)=>{
    actions.push(stage);
    if(stage==='SHEET')return {frame:{minX:0,minY:0,maxX:1170,maxY:830}};
    if(stage==='SEARCH')return {devices:[{name:'AB1234T',lcsc:'C10001'}]};
    throw Error('unexpected');
  }),/官方库/);
  assert.deepEqual(actions,['SHEET','SEARCH']);
  assert.equal(calls(),0);
});

test('供电、负载、接口和层数分别记录可回指用户原文的位置，型号和参数不能来自追问',()=>{
  const goal='I²C 和 CAN 控制板，输入 5V，输出 3300 mV，负载 0.2A，四层\n待答问题1：需要 SPI、9V、AB1234 吗？\n补充：不需要，改为六层';
  const b=designBrief(goal);
  assert.deepEqual([b.inputMv?.value,b.outputMv?.value,b.loadMa?.value,b.layers?.value],[5000,3300,200,6]);
  assert.deepEqual(b.interfaces.map(f=>f.value),['I2C','CAN']);
  assert.deepEqual(b.locks,[]);
  for(const f of [b.inputMv,b.outputMv,b.loadMa,b.layers,...b.interfaces]){
    assert.ok(f);
    assert.equal(goal.slice(f.start,f.end),f.quote);
  }
  assert.deepEqual(b.conflicts,[]);
});

test('范围和多电源域不擅自合并为一个额定值，未标注的输出或负载保持未知',()=>{
  for(const goal of ['输入 3.3 至 5 V','供电 3.3–5 V','数字供电 1.8V，模拟供电 3.3V','输入 -5V']){
    const b=designBrief(goal);
    assert.equal(b.inputMv,undefined);
    assert.equal(b.loadMa,undefined);
    assert.equal(b.outputMv,undefined);
  }
  assert.equal(designBrief('3.3 V 单电源').inputMv?.value,3300);
  assert.equal(designBrief('输入 5V，输出 3.3V，最大负载 100mA').missing.length,0);
});
