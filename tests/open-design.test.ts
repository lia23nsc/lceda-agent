import test from 'node:test';
import assert from 'node:assert/strict';
import {clarify,parsePlan,validateWiring,planDesign} from '../src/agents/open-design.ts';

const plan={title:'双排针转接',modules:['直通连接'],questions:[],parts:[
  {ref:'J1',query:'HDR 2P',purpose:'输入'},{ref:'J2',query:'HDR 2P',purpose:'输出'}]};
const pads=plan.parts.map(p=>({ref:p.ref,pins:[{number:'1',name:'VCC'},{number:'2',name:'GND'}]}));
const nets=[{name:'VCC',pins:['J1.1','J2.1']},{name:'GND',pins:['J1.2','J2.2']}];
test('STM32 拓展问清底板与独立设计，无 USB 约束',()=>{
  const goal='帮我设计一款STM32F103C8T6的板子拓展';
  assert.match(clarify(goal)!,/底板/);
  assert.equal(clarify(goal+'\n补充：全新最小系统板'),undefined);
  assert.match(clarify(goal+'\n补充：已有开发板，无引脚表')!,/排针定义/);
});
test('拒绝提示占位、漏掉指定芯片、内部时钟加晶振及额外器件',async()=>{
  assert.throws(()=>parsePlan({...plan,parts:[plan.parts[0],{...plan.parts[1],query:'器件型号或规格'}]}));
  const provider={id:'fake',complete:async()=>({content:JSON.stringify({...plan,parts:[...plan.parts,{ref:'Y1',query:'16MHz',purpose:'晶振'}]}),toolCalls:[],finishReason:'stop' as const})};
  for(const goal of ['设计STM32F103C8T6板','使用内部时钟','两只排针无其他元件'])
    await assert.rejects(planDesign(goal,provider),/两次未通过/);
});
test('新电路允许自由组合，重复位号与额外工具指令被拒',()=>{
  assert.deepEqual(parsePlan(plan),plan);
  assert.throws(()=>parsePlan({...plan,tool:'eda_project'}));
  assert.throws(()=>parsePlan({...plan,parts:[plan.parts[0],plan.parts[0]]}));
});
test('回读引脚必须全覆盖，拒绝假引脚、重复占用及悬空电源',()=>{
  assert.deepEqual(validateWiring({nets,unused:[]},pads),nets);
  for(const bad of [{nets:[nets[0]],unused:['J1.2','J2.2']},{nets:[...nets,nets[0]],unused:[]},
    {nets:[nets[0],{name:'GND',pins:['J1.2','J3.2']}],unused:[]}])
    assert.throws(()=>validateWiring(bad,pads));
});
test('模型格式失败仅纠正一次，规划不开工具',async()=>{
  let n=0;
  const p=await planDesign('两个排针直通',{id:'fake',complete:async(_,tools)=>{
    assert.equal(tools.length,0);
    return {content:++n===1?'oops':JSON.stringify(plan),toolCalls:[],finishReason:'stop' as const};
  }});
  assert.equal(n,2);
  assert.deepEqual(p,plan);
});
import {schematic} from '../src/agents/open-schematic.ts';
test('原理图调用实际引脚并核对 ERC，拒绝未确认方案及假封装',async()=>{
 const provider={id:'fake',complete:async()=>({content:JSON.stringify({nets,unused:[]}),toolCalls:[],finishReason:'stop' as const})};
 const steps:string[]=[];
 const call=async(_:string,tool:string,input:Record<string,unknown>)=>{
   steps.push(tool);
   switch(tool){
    case 'eda_search':return {devices:[{name:'HDR 2P',lcsc:'C123'}]};
    case 'eda_check_footprint':assert.deepEqual(input.names,{C123:'HDR 2P'});return {usable:['C123']};
    case 'eda_place':assert.equal(input.selectedName,'HDR 2P');return {componentId:input.designator,designator:input.designator,deviceName:'HDR 2P',lcsc:'C123',pins:pads[0]!.pins};
    case 'eda_wiring':assert.equal(input.documentWire,true);assert.deepEqual(input.nets,nets);return {wiringVerified:true};
    default:return {scope:'sch',verdict:'pass',mustFix:[],blocked:[],schematic:{components:2,erc:{errors:0},singlePinNets:[]}};
   }
 };
 await assert.rejects(schematic('test',{...plan,questions:['?']},provider,call));
 assert.equal(steps.length,0);
 assert.equal((await schematic('test',plan,provider,call)).network.length,2);
 assert.deepEqual(steps,['eda_search','eda_check_footprint','eda_place','eda_place','eda_wiring','eda_review']);
 steps.length=0;
 await assert.rejects(schematic('test',plan,provider,async(s,t,i)=>t==='eda_check_footprint'?{usable:[]}:call(s,t,i)));
 assert.deepEqual(steps,['eda_search']);
});
test('结构化网表拒绝错误引脚，不给模型执行机会',async()=>{
 const p={id:'none',complete:async()=>{throw Error('unexpected')}};
 const call=async(_:string,t:string,i:Record<string,unknown>)=>t==='eda_search'?{devices:[{name:'HDR 2P',lcsc:'C1'}]}:t==='eda_check_footprint'?{usable:['C1']}:{componentId:'a',lcsc:'C1',deviceName:'HDR 2P',designator:i.designator,pins:pads[0]!.pins};
 await assert.rejects(schematic('test',plan,p,call,{nets:[{name:'N',pins:['J1.1','J2.9']}],unused:[]}),/不存在/);
});
