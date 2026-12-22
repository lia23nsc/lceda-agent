import test from 'node:test';
import assert from 'node:assert/strict';
import {clarify,parsePlan,validateWiring,planDesign} from '../src/agents/open-design.ts';

const plan={title:'双排针转接',modules:['直通连接'],questions:[],parts:[
  {ref:'J1',query:'HDR 2P',purpose:'输入'},{ref:'J2',query:'HDR 2P',purpose:'输出'}]};
const pads=plan.parts.map(p=>({ref:p.ref,pins:[{number:'1',name:'VCC'},{number:'2',name:'GND'}]}));
const nets=[{name:'VCC',pins:['J1.1','J2.1']},{name:'GND',pins:['J1.2','J2.2']}];
test('位号类型与器件明显矛盾时定向纠偏，保留合理的多颗相同器件',async()=>{
  const cap={ref:'C1',query:'100nF 陶瓷电容',purpose:'去耦'};
  const good={...plan,parts:[cap,{...cap,ref:'C2'}]};
  const bad={...good,parts:[cap,{...cap,ref:'R2'}]};
  const asks:string[]=[];
  const provider={id:'fixture',complete:async(messages:{content:string}[])=>{
    asks.push(messages.at(-1)!.content);
    return {content:JSON.stringify(asks.length===1?bad:good),toolCalls:[],finishReason:'stop' as const};
  }};
  assert.deepEqual(await planDesign('设计双电源去耦板',provider),good);
  assert.match(asks[1]!,/R2.*电容.*重复/);
  assert.doesNotThrow(()=>parsePlan({...plan,parts:[cap,{ref:'R1',query:'1k 电阻',purpose:'电容放电'}]}));
});
test('STM32 拓展问清底板与独立设计，无 USB 约束',()=>{
  const goal='帮我设计一款STM32F103C8T6的板子拓展';
  assert.match(clarify(goal)!,/底板/);
  assert.equal(clarify(goal+'\n补充：全新最小系统板'),undefined);
  assert.match(clarify(goal+'\n补充：已有开发板，无引脚表')!,/排针定义/);
});
test('模块声明的器件必须出现在清单，澄清草案和信号名不误判',()=>{
  const draft={...plan,modules:['J1：输入','J2: 输出','U1: 信号调理','C1：旁路']};
  assert.throws(()=>parsePlan(draft),/parts.*U1.*C1/);
  assert.doesNotThrow(()=>parsePlan({...draft,questions:['需要信号调理吗？']}));
  assert.doesNotThrow(()=>parsePlan({...plan,modules:['A1: GPIO 信号，经外板 U2 输入']}));
});
test('缺清单或将清单写成字符串时反馈具体对象结构',()=>{
  const {parts,...partial}=plan;
  for(const draft of [partial,{...partial,parts:parts.map(p=>p.ref)}])
    assert.throws(()=>parsePlan(draft),/parts.*ref.*query.*purpose/);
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
const frame={minX:0,minY:0,maxX:1170,maxY:830};
function header(input:Record<string,unknown>,lcsc:string){
 const x=Number(input.x),y=Number(input.y);
 return {componentId:input.designator,designator:input.designator,deviceName:'HDR 2P',lcsc,placement:{x,y},
   pins:pads[0]!.pins.map((pin,i)=>({...pin,at:[x-20,y+i*10],side:'left'}))};
}
test('原理图调用实际引脚并核对 ERC，拒绝未确认方案及假封装',async()=>{
 const provider={id:'fake',complete:async()=>({content:JSON.stringify({nets,unused:[]}),toolCalls:[],finishReason:'stop' as const})};
 const steps:string[]=[];
 const call=async(_:string,tool:string,input:Record<string,unknown>)=>{
   steps.push(tool);
   switch(tool){
    case 'eda_inspect':assert.equal(input.sheet,true);return {frame};
    case 'eda_search':return {devices:[{name:'HDR 2P',lcsc:'C123'}]};
    case 'eda_check_footprint':assert.deepEqual(input.names,{C123:'HDR 2P'});return {usable:['C123']};
    case 'eda_place':assert.equal(input.selectedName,'HDR 2P');return header(input,'C123');
    case 'eda_wiring':assert.deepEqual(input.sheet,{minX:35,minY:120,maxX:1135,maxY:795});assert.equal(input.documentWire,true);assert.deepEqual(input.nets,nets);return {wiringVerified:true,sheetVerified:true};
    default:return {scope:'sch',verdict:'pass',mustFix:[],blocked:[],schematic:{components:2,erc:{errors:0},singlePinNets:[]}};
   }
 };
 await assert.rejects(schematic('test',{...plan,questions:['?']},provider,call));
 assert.equal(steps.length,0);
 assert.equal((await schematic('test',plan,provider,call)).network.length,2);
 assert.deepEqual(steps,['eda_inspect','eda_search','eda_check_footprint','eda_place','eda_place','eda_wiring','eda_review']);
 steps.length=0;
 await assert.rejects(schematic('test',plan,provider,async(s,t,i)=>t==='eda_check_footprint'?{usable:[]}:call(s,t,i)));
 assert.deepEqual(steps,['eda_inspect','eda_search']);
 steps.length=0;
 await assert.rejects(schematic('test',plan,provider,async(s,t,i)=>t==='eda_inspect'?{}:call(s,t,i)),/图框/);
 assert.equal(steps.length,0);
 await assert.rejects(schematic('test',plan,provider,async(s,t,i)=>t==='eda_wiring'?{wiringVerified:true}:call(s,t,i)),/图框/);
 assert(!steps.includes('eda_review'));
 for(const invalid of [{placement:undefined},{placement:{x:0,y:0}},{pins:pads[0]!.pins}]){
   steps.length=0;
   await assert.rejects(schematic('test',plan,provider,async(s,t,i)=>{
     const result=await call(s,t,i);
     return t==='eda_place'?{...result,...invalid}:result;
   }),/放置|引脚越界/);
   assert.deepEqual(steps,['eda_inspect','eda_search','eda_check_footprint','eda_place']);
 }
});
test('结构化网表拒绝错误引脚，不给模型执行机会',async()=>{
 const p={id:'none',complete:async()=>{throw Error('unexpected')}};
 const call=async(_:string,t:string,i:Record<string,unknown>)=>t==='eda_inspect'?{frame}:t==='eda_search'?{devices:[{name:'HDR 2P',lcsc:'C1'}]}:t==='eda_check_footprint'?{usable:['C1']}:header(i,'C1');
 await assert.rejects(schematic('test',plan,p,call,{nets:[{name:'N',pins:['J1.1','J2.9']}],unused:[]}),/不存在/);
});
test('规划错误分别报告空模块、缺器件和超量，保留澄清',()=>{
  assert.throws(()=>parsePlan({...plan,modules:[]}),/modules/)
  assert.throws(()=>parsePlan({...plan,parts:[]}),/实际 0/)
  assert.throws(()=>parsePlan({...plan,parts:Array(33).fill(plan.parts[0])}),/33/)
  assert.deepEqual(parsePlan({...plan,parts:[],modules:[],questions:['输入电压？']}).parts,[])
})
test('单页放置在预留区域内，超量在查询前停止',async()=>{
  const provider={id:'fake',complete:async()=>{throw Error('无模型')}}
  const parts=Array.from({length:21},(_,i)=>({...plan.parts[0]!,ref:'J'+(i+1)}))
  const points:number[][]=[]
  const call=async(stage:string,_:string,input:Record<string,unknown>)=>{
    if(stage==='SHEET')return {frame};
    if(stage==='SEARCH')return {devices:[{name:'HDR 2P',lcsc:'C123'}]}
    if(stage==='FOOTPRINT')return {usable:['C123']}
    const x=Number(input.x),y=Number(input.y)
    points.push([x,y])
    return {componentId:input.designator,designator:input.designator,deviceName:'HDR 2P',lcsc:'C123',placement:{x,y},pins:[{number:'1',name:'1',at:[x-20,y]}]}
  }
  await assert.rejects(schematic('test',{...plan,parts},provider,async()=>{throw Error('禁止查询')}),/单页/)
  for(const n of [2,12,13,20]){
    points.length=0
    await assert.rejects(schematic('test',{...plan,parts:parts.slice(0,n)},provider,call),/无模型/)
    assert.equal(points.length,n)
    for(const [i,[x,y]] of points.entries()){
      assert(x!>=120&&x!<=1020&&y!>=180&&y!<=680)
      for(const [a,b] of points.slice(0,i))assert(Math.abs(a!-x!)>=220||Math.abs(b!-y!)>=160)
    }
  }
  points.length=0;
  await assert.rejects(schematic('test',plan,provider,async(...args:Parameters<typeof call>)=>
    args[0]==='SHEET'?{frame:{minX:-2000,maxX:-830,minY:200,maxY:1030}}:call(...args)),/无模型/);
  assert.equal(points.length,2);
  assert(points.every(([x,y])=>x<0&&y>=320&&y<=995));
  await assert.rejects(schematic('test',plan,provider,async(...args:Parameters<typeof call>)=>{
    const r=await call(...args)
    if(r.pins)r.pins[0]!.at=[1200,500]
    return r
  }),/引脚越界/)
})
test('两次为空只追问，不从问题中的示例锁定器件',async()=>{
  let calls=0
  const provider={id:'fake',complete:async()=>({content:JSON.stringify(++calls<3?{...plan,parts:[]}:plan),toolCalls:[],finishReason:'stop' as const})}
  const goal='排针转接板\n待答问题1：需要 STM32F103C8T6 吗？\n补充：不要'
  const pending=await planDesign(goal,provider)
  assert.equal(calls,2)
  assert.equal(pending.parts.length,0)
  assert(pending.questions.length)
  assert.deepEqual(await planDesign(goal,provider),plan)
})
