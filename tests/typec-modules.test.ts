import test from 'node:test';
import assert from 'node:assert/strict';
import {planSchematicLayout} from '../src/lceda/schematic-plan.ts';
import {validateDraft} from '../src/agents/typec-input.ts';
import {verifiedExits,rolesFor,validateSpec,type FlowState} from '../src/agent/workflow-state.ts';
import {expectedNets} from '../src/design/recipes/usb-c-power.ts';
import {fixtureSteps} from './fixtures/typec-workflow.ts';

const goal='设计一块 USB-C 5V 取电板，3.3V 稳压输出，负载 50mA，另加5V输出负载30mA，2P排针输出，无需数据和PD。';
const draft={task:'usb_c_power_sink',voltageMv:5000,output:'header_2p',dataTransfer:false,
  powerDelivery:false,preferences:[],regulatedMv:3300,currentMa:50,auxMa:30};
test('双输出负载独立，超出总预算或缺失参数停止',()=>{
  const spec=validateDraft(goal,draft);
  assert.equal(rolesFor(spec).length,8);
  assert.ok(validateSpec(spec).ok);
  assert.throws(()=>validateDraft(goal.replace('30mA',''),draft));
  assert.throws(()=>validateDraft(goal.replace('30mA','60mA'),{...draft,auxMa:60}));
  assert.throws(()=>validateDraft(goal,{...draft,auxMa:31}));
  const placed=Object.fromEntries(fixtureSteps.slice(3,7).map(f=>[f.action.role,f.data]));
  const pins=(...names:string[])=>names.map((name,i)=>({name,number:String(i+1)}));
  for(const [role,designator] of [['filterCap','C1'],['outCap','C2'],['aux','P2']] as const)
    placed[role]={designator,pins:pins('1','2')};
  placed.ldo={designator:'U1',pins:pins('GND','VOUT','VIN')};
  const result=expectedNets({spec,placed} as FlowState);
  assert.ok(result.ok);
  for(const [name,ref] of [['3V3','P1.1'],['VBUS_5V','P2.1'],['GND','P2.2']] as const)
    assert.ok(result.value.find(n=>n.name===name)?.pins.includes(ref));
});
test('左右引脚不允许直接垂直接到主干',()=>{
  const pins=['left','right'].map((side,i)=>({ref:'R'+i+'.1',geom:{side,x:i*200,y:i*120,pinId:String(i),pinNumber:'1',pinName:'1',length:20}}));
  const result=planSchematicLayout([{name:'N',pins}],pins,[],[]);
  assert.ok(result.ok);
  for(const p of pins){
    const layout=result.layouts.find(l=>l.refs.includes(p.ref))!;
    assert.ok([layout.trunk,layout.stub,...layout.drops].some(s=>s?.some(([x,y],i)=>x===p.geom.x && y===p.geom.y &&
      s[1-i]![1]===y && (s[1-i]![0]-x)*(p.geom.side==='left'?-1:1)>=20)));
  }
});

test('稳压板出线证据必须完整且无残余斜线',()=>{
  const report={checked:25,unknown:0,diagonal:[]};
  assert.ok(verifiedExits(report,21));
  for(const value of [null,{}, {...report,checked:20},{...report,unknown:1},{...report,diagonal:[{}]}])
    assert.equal(verifiedExits(value,21),false);
});
