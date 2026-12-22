import test from 'node:test';
import assert from 'node:assert/strict';
import {sheetArea, auditSheet, sheetProbe} from '../src/lceda/schematic-sheet.ts';

const frame={minX:-1500,minY:200,maxX:-330,maxY:1030};
const area={minX:-1465,minY:320,maxX:-365,maxY:995};
const box={minX:-1200,minY:400,maxX:-490,maxY:850};
const observed={frame,parts:box,wires:box,text:box,partCount:2,wireCount:3,textCount:2,labels:['GND']};

test('偏移图框按真实边界保留边距及标题栏，异常图框不能按默认纸张继续',()=>{
  assert.deepEqual(sheetArea(frame),area);
  for(const value of [undefined,null,{...frame,minY:NaN},{...frame,maxX:-1501},{...frame,minY:950}])
    assert.throws(()=>sheetArea(value),/图框/);
});

test('图框变化、部分图元缺失及越界必须中断',()=>{
  auditSheet(observed,area,2,['GND']);
  for(const diff of [{frame:{...frame,minY:201}},{partCount:1},{parts:null},{wireCount:0},{text:null},
      {parts:{...box,minY:319}},{wires:{...box,maxX:-364}},{text:{...box,maxY:996}}])
    assert.throws(()=>auditSheet({...observed,...diff},area,2,['GND']));
});

test('器件文字和其他网络的网标不能替代缺失网标',()=>{
  auditSheet({...observed,wireCount:0,labels:[]},area,2,[]);
  assert.throws(()=>auditSheet({...observed,labels:[]},area,2,['GND']),/网标/);
  assert.throws(()=>auditSheet(observed,area,2,['GND','SWDIO']),/SWDIO/);
});

test('SDK 图页身份、图框数量及可见属性过滤',async t=>{
  const run=new Function('eda','return (async()=>{'+sheetProbe('project','page',true)+'})()');
  const id=(primitiveId:string)=>({primitiveId});
  let page='page', project='project', frames=[id('frame')], ready=true;
  let attributes:object[]=[
    {...id('title'),parentPrimitiveId:'frame',valueVisible:true},
    {...id('label'),getState_ParentPrimitiveId:()=> 'w1',getState_ValueVisible:()=>true,getState_Value:()=> 'GND'},
    {...id('ref'),parentPrimitiveId:'a',valueVisible:true,value:'SWDIO'},
    {...id('hidden'),parentPrimitiveId:'a',valueVisible:false}];
  const eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:project})},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:page})},
    dmt_EditorControl:{openDocument:()=>true,waitForDocumentReady:()=>true},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:ready})},
    sch_PrimitiveComponent:{getAll:(kind:string)=>kind==='sheet'?frames:[id('a'),id('b')]},
    sch_PrimitiveWire:{getAll:()=>[
      {...id('w1'),net:'GND'},{...id('w2'),getState_Net:()=> 'GND'},{...id('w3'),net:'SWDIO'}]},
    sch_PrimitiveAttribute:{getAll:()=>attributes},
    sch_Primitive:{getPrimitivesBBox:(ids:string[])=>{
      assert(!ids.includes('title')&&!ids.includes('hidden'));
      return ids[0]==='frame'?frame:box;
    }}
  };
  const {paths,...drawing}=await run(eda);
  assert.deepEqual(drawing,observed);
  assert.deepEqual(paths.map((p:{net:string})=>p.net),['GND','GND','SWDIO']);
  const g1={...id('g1'),parentPrimitiveId:'w1',valueVisible:true,value:'GND'};
  const g2={...g1,...id('g2'),parentPrimitiveId:'w2'};
  const swd={...g1,...id('swd'),parentPrimitiveId:'w3',value:'SWDIO'};
  const expected=['GND','GND','SWDIO'];
  attributes=[swd,g1,g2];
  auditSheet(await run(eda),area,2,expected);
  await t.test('同名支线隐藏一个网标时不能由另一支线抵扣',async()=>{
    attributes=[g1,{...g2,valueVisible:false,keyVisible:true},swd];
    const snapshot=await run(eda);
    assert.throws(()=>auditSheet(snapshot,area,2,expected),/网标 GND/);
  });
  await t.test('可见文字与父导线的网络互换时拒绝',async()=>{
    attributes=[{...g1,value:'SWDIO'},g2,{...swd,value:'GND'}];
    const snapshot=await run(eda);
    assert.throws(()=>auditSheet(snapshot,area,2,expected),/网标/);
  });
  await t.test('同一导线两条可见同名属性只计一个网标',async()=>{
    attributes=[g1,{...g2,parentPrimitiveId:'w1'},swd];
    const snapshot=await run(eda);
    assert.throws(()=>auditSheet(snapshot,area,2,expected),/网标 GND/);
  });
  ready=false;await assert.rejects(run(eda),/同步/);ready=true;
  page='other';await assert.rejects(run(eda),/图页/);
  page='page';project='other';await assert.rejects(run(eda),/工程/);
  project='project';frames=[];await assert.rejects(run(eda),/图框/);
  frames=[id('a'),id('b')];await assert.rejects(run(eda),/图框/);
});
