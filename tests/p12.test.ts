import test from 'node:test';
import assert from 'node:assert/strict';
import {askJson,validateWiring} from '../src/agents/open-design.ts';
import {compileCircuit,generateCircuit} from '../src/agents/circuit.ts';
import {f103Knowledge,reviewedKnowledge} from '../src/agents/f103.ts';

const pins={1:'VCC',7:'NRST',8:'GND',9:'VCC',23:'GND',24:'VCC',34:'SWDIO',35:'GND',36:'VCC',37:'SWCLK',44:'BOOT0',47:'GND',48:'VCC'};
const item=(ref:string,spec:string,...signals:string[])=>({ref,spec,pins:Object.fromEntries(signals.map((s,i)=>[i+1,s]))});
const parts=[{ref:'U1',spec:'STM32F103C8T6',pins},item('J1','HDR2','VCC','GND'),item('J2','HDR4','VCC','GND','SWDIO','SWCLK'),
 item('J3','HDR2','NRST','GND'),item('R1','10k','BOOT0','GND'),item('C7','100nF','NRST','GND'),
 ...['100nF','100nF','100nF','4.7uF','1uF','10nF'].map((s,i)=>item('C'+(i+1),s,'VCC','GND'))];
test('硬件规则拒绝漏件、反接、电源错脚、时钟和额外命令',()=>{
  assert.equal(compileCircuit({parts},f103Knowledge).wiring.unused.length,35);
  for(const bad of [parts.slice(0,-1),[...parts,item('Y1','8MHz','VCC','GND')],
    parts.map(p=>p.ref==='J2'?item('J2','HDR4','VCC','GND','SWCLK','SWDIO'):p),
    parts.map(p=>p.ref==='R1'?item('R1','10k','BOOT0','VCC'):p),
    parts.map(p=>p.ref==='U1'?{...p,pins:{...pins,48:'GND'}}:p)])
    assert.throws(()=>compileCircuit({parts:bad},f103Knowledge));
  assert.throws(()=>compileCircuit({parts,tool:'write'},f103Knowledge));
});
test('反馈包含失败原稿与具体问题，纠正后通过',async()=>{
 let n=0;
 await generateCircuit('STM32F103C8T6',f103Knowledge,{id:'test',complete:async(messages,tools)=>{
   assert.equal(tools.length,0);
   if(n)assert.match(JSON.stringify(messages),/10nF/);
   return {finishReason:'stop',toolCalls:[],content:JSON.stringify({parts:n++?parts:parts.slice(0,-1)})};
 }},()=>{});
 assert.equal(n,2);
});

test('手册摘要、版本、图表或引脚变化时阻止自动采纳',()=>{
  const {source,sha256,revision,labels}=f103Knowledge;
  const pages={1:28,7:28,8:28,9:28,23:30,24:30,34:31,35:31,36:31,37:32,44:32,47:33,48:33};
  const facts={source,sha256,revision,labels,pages,figurePage:36,bulkPin:'VDD3',bulk:'4.7uF',values:['1uF','10nF','100nF','4.7uF']};
  assert.equal(reviewedKnowledge(facts).model,f103Knowledge.model);
  for(const change of [{source:'unknown'},{pages:{}},{sha256:'changed'},{revision:'new'},{labels:{...labels,34:'NC'}},{bulkPin:'VDD1'},{values:[]}]){
    assert.throws(()=>reviewedKnowledge({...facts,...change}));
  }
});
test('连续错误只允许四次，明确指出 VBAT 遗漏',async()=>{
 let count=0;
 await assert.rejects(generateCircuit('STM32F103C8T6',f103Knowledge,{id:'fake',complete:async()=>{
   count++;
   return {content:JSON.stringify({parts:[{...parts[0],pins:{}}]}),finishReason:'stop',toolCalls:[]};
 }},()=>{}),/预算耗尽.*VBAT/);
 assert.equal(count,4);
});

test('通用分压电路按实际引脚反馈纠正虚构脚号，不依赖 MCU 规则',async()=>{
  const parts=['J1','R1','R2'].map(ref=>({ref,pins:['1','2',...(ref==='J1'?['3']:[])].map(number=>({number,name:number}))}));
  const draft=(pin:string)=>({unused:[],nets:[
    {name:'VIN',pins:['J1.1','R1.1']},{name:'MID',pins:['R1.2',pin,'J1.2']},{name:'GND',pins:['R2.2','J1.3']}
  ]});
  let calls=0;
  const nets=await askJson({id:'fixture',complete:async(messages)=>{
    if(calls){
      assert.equal(messages[2]?.role,'assistant');
      assert.match(messages[2]!.content,/R2.9/);
      assert.match(messages[3]!.content,/不存在/);
    }
    return {finishReason:'stop',toolCalls:[],content:JSON.stringify(draft(calls++?'R2.1':'R2.9'))};
  }},'连线',parts,v=>validateWiring(v,parts));
  assert.equal(nets.length,3);
  assert.equal(calls,2);
});

test('额外复位电阻的反馈需明确位号和删除动作',()=>{
  assert.throws(()=>compileCircuit({parts:[...parts,item('R9','10k','NRST','GND')]},f103Knowledge),/R9.*删除/);
});