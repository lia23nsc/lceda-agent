import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDraft} from '../src/agents/typec-input.ts';
import {classify,queries} from '../src/design/recipes/typec-selection.ts';
import {expectedNets} from '../src/design/recipes/usb-c-power.ts';
import {rolesFor,validateSpec,type FlowState} from '../src/agent/workflow-state.ts';
import {fixtureSteps} from './fixtures/typec-workflow.ts';
import {checkFilter} from '../scripts/typec-topology.ts';

const goal='设计一块 USB-C 5V 取电板，增加一个滤波电容，2P 排针输出，无需数据和 PD。';
const draft={task:'usb_c_power_sink',voltageMv:5000,output:'header_2p',dataTransfer:false,
  powerDelivery:false,preferences:[],filterCap:true};
test('滤波电容可独立请求，禁止模型增删及忽略容量约束',()=>{
  assert.equal(rolesFor(validateDraft(goal,draft)).length,5);
  assert.equal(rolesFor(validateDraft(goal.replace('增加','增加一个电源指示灯，增加'),{...draft,indicator:true})).length,7);
  for(const text of ['不要','增加两个','增加10uF',''])
    assert.throws(()=>validateDraft(goal.replace('增加一个',text),draft));
  assert.throws(()=>validateDraft(goal.replace('增加一个滤波电容',''),draft));
  assert.throws(()=>validateDraft(goal,{...draft,filterCap:false}));
});
test('电容必须匹配容量、耐压、介质、封装和双脚',()=>{
  const c={query:queries[5]!,name:'1uF',code:'C12',footprint:'C0603',voltage:'16V',
    pins:['1=1','2=2'],description:'容值:1uF;额定电压:16V;温度系数:X7R;'};
  assert.equal(classify(c),'filterCap');
  for(const patch of [{pins:['1=1']},{footprint:'C0402'},{voltage:'6.3V',description:c.description.replace('16V','6.3V')},
    ...['11uF','100nF'].map(v=>({description:c.description.replace('1uF',v)})),{description:c.description.replace('X7R','Y5V')}])
    assert.notEqual(classify({...c,...patch}),'filterCap');
});
test('C1 只并联在电源两端，缺件或错接拒绝验收',()=>{
  const placed=Object.fromEntries(fixtureSteps.slice(3,7).map(f=>[f.action.role,f.data]));
  const state={spec:validateDraft(goal,draft),placed} as FlowState;
  assert.equal(expectedNets(state).ok,false);
  placed.filterCap={designator:'C1',pins:['1','2'].map(number=>({number,name:number}))};
  const nets=expectedNets(state);
  assert.ok(nets.ok);
  const parts=Object.values(state.placed).filter(p=>p!==undefined);
  checkFilter(nets.value,parts,false);
  nets.value.find(n=>n.name==='CC1')!.pins.push('C1.2');
  assert.throws(()=>checkFilter(nets.value,parts,false));
});
test('拒绝非用户来源的滤波要求及未授权的电容料号',()=>{
  const spec=validateDraft(goal,draft);
  assert.ok(validateSpec(spec).ok);
  assert.equal(validateSpec({...spec,filterCap:{value:true,source:'assumption'}}).ok,false);
  assert.equal(validateSpec({...spec,filterCap:undefined,lockedParts:{filterCap:'C12'}}).ok,false);
});
