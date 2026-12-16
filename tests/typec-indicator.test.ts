import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDraft} from '../src/agents/typec-input.ts';
import {classify,queries} from '../src/design/recipes/typec-selection.ts';
import {checkIndicator} from '../scripts/typec-topology.ts';
import {expectedNets} from '../src/design/recipes/usb-c-power.ts';
import {fixtureSteps} from './fixtures/typec-workflow.ts';
import {begin,createFlow,settle} from '../src/agent/workflow-state.ts';
import {AUTO_ID} from '../src/design/recipes/typec-selection.ts';
import {nextAction} from '../src/design/recipes/usb-c-power.ts';
import type {FlowState} from '../src/agent/workflow-state.ts';

test('18 步指示灯工程拒绝沿用四器件验收回执',()=>{
  const init=createFlow({taskId:'led',modelId:AUTO_ID,spec:validateDraft(goal,draft),maxSteps:18});
  assert.ok(init.ok);
  let flow=init.value;
  const codes=['C456012','C269716','C124375','C42','C43'];
  const names=['J1','R1','R2','P1','R3','D1'];
  for(let i=0;i<18;i++){
    if(i===1) flow.spec.lockedParts={usb:codes[0],cc1:codes[1],cc2:codes[1],output:codes[2],limit:codes[3],led:codes[4]};
    const nets=i===9?expectedNets(flow):null;
    const action=nextAction(flow,nets?.ok?{nets:nets.value}:undefined);
    assert.ok(action.ok);
    const started=begin(flow,action.value);
    assert.ok(started.ok);
    const pending=started.value.pending!;
    const fixture=fixtureSteps[i<7?i:i<9?4:i-2]!;
    const apply=(data:Record<string,unknown>)=>settle(started.value,{
      seq:pending.seq,version:pending.version,project:fixture.project,result:{ok:true,data}});
    let data=fixture.data;
    if ([1,2,7,8,10,11,13,16].includes(i)) assert.equal(apply(data).ok,false);
    if(i===1)data={devices:codes.map(lcsc=>({lcsc}))};
    if(i===2)data={...data,checked:5,usable:codes};
    if(i===7 || i===8)data={...data,lcsc:codes[i-4],componentId:names[i-3],designator:names[i-3],
      pins:['1','2'].map((number,j)=>({number,name:i===7?number:['+','-'][j]}))};
    if(i===10)data={...data,schematic:{components:6,nets:5,erc:{errors:0},singlePinNets:[]}};
    if(i===11)data={...data,after:6,designators:names,pcbNets:['VBUS_5V','GND','CC1','CC2','LED_A']};
    if(i===13)data={...data,components:6,placed:names.map((des,j)=>({des,x:j*100,y:100}))};
    if(i===16)data={...data,pcbContent:{components:6,hasOutline:true}};
    const next=apply(data);
    if(!next.ok) throw Error(i+' '+next.error.message);
    flow=next.value;
  }
  assert.deepEqual([flow.stage,flow.version,flow.nextSeq],['DONE',12,18]);
});

const goal='设计一块 USB-C 5V 取电板，增加一个电源指示灯，2P 排针输出，无需数据和 PD。';
const draft={task:'usb_c_power_sink',voltageMv:5000,output:'header_2p',dataTransfer:false,
  powerDelivery:false,preferences:[],indicator:true};
test('指示灯必须有原文依据，拒绝省略、否定或额外要求',()=>{
  assert.equal(validateDraft(goal,draft).indicator?.value,true);
  assert.throws(()=>validateDraft(goal,{...draft,indicator:false}));
  for(const phrase of ['不要','增加两个','增加蓝色',''])
    assert.throws(()=>validateDraft(goal.replace('增加一个电源指示灯',phrase?phrase+'电源指示灯':''),draft));
});
test('指示灯和电阻须有匹配封装、极性和电气证据',()=>{
  const led={query:queries[3]!,name:'red',code:'C12',footprint:'LED0603-R-RD',voltage:'',
    pins:['1=+','2=-'],description:'发光颜色:红色;正向压降(Vf):2V;功率:60mW;正向电流:20mA;'};
  assert.equal(classify(led),'led');
  for(const patch of [{pins:['1=1','2=2']},{description:''},{footprint:'R0603'}])
    assert.notEqual(classify({...led,...patch}),'led');
  const limit={...led,query:queries[4]!,footprint:'R0603',pins:['1=1','2=2'],description:'阻值:1kΩ;精度:±1%;功率:62.5mW;'};
  assert.equal(classify({...limit,description:'阻值:1kΩ;精度:±0.25%;功率:100mW;'}),'limit');
  assert.notEqual(classify({...limit,description:'阻值:1kΩ;精度:±5%;功率:100mW;'}),'limit');
  assert.equal(classify(limit),'limit');
  assert.notEqual(classify({...limit,description:limit.description.replace('1k','11k')}),'limit');
});
test('按符号极性接线，拒绝缺限流、未知极性',()=>{
  const placed=Object.fromEntries(fixtureSteps.slice(3,7).map(f=>[f.action.role,f.data]));
  const state={spec:validateDraft(goal,draft),placed} as FlowState;
  assert.equal(expectedNets(state).ok,false);
  placed.limit={designator:'R3',pins:[{number:'1',name:'1'},{number:'2',name:'2'}]};
  for(const [a,k] of [['1','2'],['2','1']] as const){
    placed.led={designator:'D1',pins:[{number:a,name:'+'},{number:k,name:'-'}]};
    const result=expectedNets(state);
    assert.ok(result.ok);
    const parts=Object.values(state.placed).filter(p=>p!==undefined);
    checkIndicator(result.value,parts);
    const reversed=structuredClone(result.value);
    reversed.find(n=>n.name==='LED_A')!.pins[0]='D1.'+k;
    assert.throws(()=>checkIndicator(reversed,parts));
    const pins=(n:string)=>result.value.find(v=>v.name===n)!.pins;
    assert.deepEqual(pins('LED_A'),['D1.'+a,'R3.2']);
    assert.ok(pins('GND').includes('D1.'+k));
    assert.ok(pins('VBUS_5V').includes('R3.1'));
  }
  placed.led.pins[0].name='?';
  assert.equal(expectedNets(state).ok,false);
});
