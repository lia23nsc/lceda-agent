import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDraft,extract,regulatorBudget} from '../src/agents/typec-input.ts';
import {expectedNets,nextAction,checkAction} from '../src/design/recipes/usb-c-power.ts';
import {classify,AUTO_ID} from '../src/design/recipes/typec-selection.ts';
import {createFlow,begin,settle,rolesFor,validateSpec,type FlowState} from '../src/agent/workflow-state.ts';
import {capacitorDistances,checkRegulator} from '../scripts/typec-topology.ts';
import {fixtureSteps} from './fixtures/typec-workflow.ts';

const goal='设计一块 USB-C 5V 取电板，3.3V 稳压输出，负载 50mA，2P 排针输出，无需数据和 PD。';
const draft={task:'usb_c_power_sink',voltageMv:5000,output:'header_2p',dataTransfer:false,
  powerDelivery:false,preferences:[],regulatedMv:3300,currentMa:50};
test('缺载流需求不调用模型，拒绝超限、伪造电流和电压',async()=>{
  let calls=0;
  await assert.rejects(extract(goal.replace('负载 50mA',''),{id:"fixture",complete:async()=>{calls++;throw Error()}}),/CONFIRM_REQUIRED/);
  assert.equal(calls,0);
  for(const currentMa of [0,101,500]) assert.throws(()=>validateDraft(goal.replace('50mA',currentMa+'mA'),{...draft,currentMa}));
  assert.throws(()=>validateDraft(goal,{...draft,currentMa:51}));
  assert.throws(()=>validateDraft(goal,{...draft,regulatedMv:5000}));
  const spec=validateDraft(goal,draft);
  assert.deepEqual(validateDraft(goal.replace('3.3V','并提供3.3V LDO'),draft),spec);
  assert.throws(()=>validateDraft(goal.replace('3.3V','不要3.3V'),draft));
  assert.equal(rolesFor(spec).length,7);
  assert.equal(validateSpec({...spec,currentMa:{source:'unknown',value:null}}).ok,false);
});
test('稳压板必须隔离输入输出，LDO 错脚或缺电容均停止',()=>{
  const placed=Object.fromEntries(fixtureSteps.slice(3,7).map(f=>[f.action.role,f.data]));
  const state={spec:validateDraft(goal,draft),placed} as FlowState;
  const pins=(...names:string[])=>names.map((name,i)=>({name,number:String(i+1)}));
  placed.ldo={designator:'U1',pins:pins('GND','VOUT','VIN')};
  placed.filterCap={designator:'C1',pins:pins('1','2')};
  assert.equal(expectedNets(state).ok,false);
  placed.outCap={designator:'C2',pins:pins('1','2')};
  const result=expectedNets(state);
  assert.ok(result.ok);
  assert.deepEqual(result.value.find(n=>n.name==='3V3')?.pins,['C2.1','P1.1','U1.2']);
  assert.ok(!result.value.find(n=>n.name==='VBUS_5V')?.pins.includes('P1.1'));
  const parts=Object.values(state.placed).filter(p=>p!==undefined);
  checkRegulator(result.value,parts,false);
  result.value.find(n=>n.name==='VBUS_5V')!.pins.push('P1.1');
  assert.throws(()=>checkRegulator(result.value,parts,false));
  const combined=validateDraft(goal.replace('3.3V','增加一个电源指示灯，增加一个滤波电容，3.3V'),
    {...draft,indicator:true,filterCap:true});
  assert.equal(rolesFor(combined).length,9);
  placed.limit={designator:'R3',pins:pins('1','2')};
  placed.led={designator:'D1',pins:pins('+','-')};
  const full=expectedNets({...state,spec:combined});
  assert.ok(full.ok);
  checkRegulator(full.value,Object.values(state.placed).filter(p=>p!==undefined),true);
  placed.ldo.pins=pins('GND','VIN','VOUT');
  assert.equal(expectedNets(state).ok,false);
});
test('拒绝错误型号、封装与引脚',()=>{
  const c={query:'MCP1700T-3302',code:'C12',name:'MCP1700T-3302E/TT',description:'工作电压:6V;输出电压:3.3V;输出电流:250mA;输出类型:固定;',voltage:'',footprint:'SOT-23-3',pins:['1=GND','2=VOUT','3=VIN']};
  assert.equal(classify(c),'ldo');
  for(const patch of [{description:'输出电压:3.3V;'},{name:'MCP1700T-1802E/TT'},{footprint:'SOT-89'},{pins:['1=GND','2=VIN','3=VOUT']}])
    assert.notEqual(classify({...c,...patch}),'ldo');
});

test('50 mA 的额定损耗与高输入电压下的热估算分开记录',()=>{
  const budget=regulatorBudget(50);
  assert.equal(budget.nominalLossMw,85);
  assert.equal(budget.lossMw,97.5);
  assert.equal(budget.headroomMv,1100);
  assert.equal(budget.estimatedJunctionC,60.67);
  assert.throws(()=>regulatorBudget(100.1));
});
test('草案纠正仅给出字段名，不回显模型擅自添加的内容',async()=>{
  let calls=0;
  const result=await extract(goal,{id:"fixture",complete:async(messages:{content:string}[])=>{
    if (++calls===2) {
      assert.match(messages[0]!.content,/请核对 currentMa/);
      assert.doesNotMatch(messages[0]!.content,/injected/);
    }
    return {content:JSON.stringify(calls===1?{...draft,currentMa:40,injected:true}:draft),toolCalls:[],finishReason:'stop'};
  }});
  assert.equal(result.regulatorBudget?.loadMa,50);
});

test('两只电容共用一个料号，稳压布局不接受旧间距',()=>{
  const initial=createFlow({taskId:'ldo',modelId:AUTO_ID,spec:validateDraft(goal,draft),maxSteps:19});
  assert.ok(initial.ok);
  let flow=initial.value;
  const codes=['C456012','C269716','C124375','C40','C41'];
  const names=['J1','R1','R2','P1','C1','U1','C2'];
  for(let i=0;i<=14;i++){
    if(i===1)flow.spec.lockedParts={usb:codes[0],cc1:codes[1],cc2:codes[1],output:codes[2],
      filterCap:codes[4],ldo:codes[3],outCap:codes[4]};
    const nets=i===10?expectedNets(flow):null;
    const action=nextAction(flow,nets?.ok?{nets:nets.value}:undefined);
    assert.ok(action.ok);
    if(i===14){
      assert.deepEqual(action.value.input,{engine:'cluster',gap:240,regulatorGroup:true});
      assert.equal(checkAction(flow,fixtureSteps[11]!.action).ok,false);
      return;
    }
    const started=begin(flow,action.value);
    assert.ok(started.ok);
    const pending=started.value.pending!;
    const fixture=fixtureSteps[i<7?i:i<10?4:i-3]!;
    let data=fixture.data;
    if(i===1)data={devices:codes.map(lcsc=>({lcsc}))};
    if(i===2)data={...data,checked:5,usable:codes};
    if(i>=7 && i<=9)data={...data,lcsc:codes[i===8?3:4],componentId:names[i-3],designator:names[i-3],
      pins:(i===8?['GND','VOUT','VIN']:['1','2']).map((name,j)=>({name,number:String(j+1)}))};
    if(i===11)data={...data,schematic:{components:7,nets:5,erc:{errors:0},singlePinNets:[]}};
    if(i===12)data={...data,after:7,designators:names,pcbNets:flow.nets.map(n=>n.name)};
    const next=settle(started.value,{seq:pending.seq,version:pending.version,project:fixture.project,result:{ok:true,data}});
    if(!next.ok)throw Error(i+' '+next.error.message);
    flow=next.value;
  }
});

test('稳压布局报告按位号计算毫米距离，缺件拒绝',()=>{
  const placed=[{des:'C1',x:300,y:-400},{des:'U1',x:0,y:0},{des:'C2',x:100,y:0}];
  assert.deepEqual(capacitorDistances(placed),[{name:'C1',anchorMm:12.7},{name:'C2',anchorMm:2.54}]);
  assert.throws(()=>capacitorDistances(placed.slice(1)));
});
