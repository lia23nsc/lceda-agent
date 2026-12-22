import test from 'node:test';
import assert from 'node:assert/strict';
import {sheetPositions} from '../src/agents/sheet-placement.ts';

const frame={minX:35,maxX:1135,minY:120,maxY:795};
const part=(ref:string,purpose:string,query=ref)=>({ref,purpose,query});
const headers=(n:number)=>Array.from({length:n},(_,i)=>part('J'+(i+1),'排针'));

test('器件顺序不影响输入、核心、输出和去耦分区，返回值与位号顺序对应',()=>{
  const parts=[part('J2','输出排针'),part('R1','复位'),part('C2','100n VDD'),
    part('J1','3V3 input'),part('U1','主控'),part('C1','电源去耦')];
  const points=sheetPositions(parts,frame);
  assert.deepEqual(sheetPositions(parts.toReversed(),frame).reverse(),points);
  const [output,reset,c2,input,mcu,c1]=points;
  assert(input.x<mcu.x&&mcu.x<output.x);
  assert(c1.y>mcu.y&&c2.y>mcu.y&&reset.y<mcu.y);
  assert.equal(c1.y,c2.y);
});

test('主控周围给长引脚、导线和文字留空间',()=>{
  const [chip,...others]=sheetPositions([part('U1','HSI','STM32F103C8T6'),...headers(11)],frame);
  assert(Math.abs(chip.x-585)<30&&Math.abs(chip.y-457.5)<30);
  for(const p of others)assert(Math.abs(p.x-chip.x)>=220||Math.abs(p.y-chip.y)>=200);
});

test('去耦用途提及主控型号时保持电源分区，填满上行后再向下排',()=>{
  const caps=Array.from({length:6},(_,i)=>part('C'+(i+1),'STM32 VDD 旁路'));
  const [chip,input,output,reset,...ps]=sheetPositions([
    part('U1','主控'),part('J1','供电输入'),part('J2','SWD'),part('J3','NRST'),...caps,
  ],frame);
  assert(input.x<chip.x&&output.x>chip.x&&reset.y<chip.y);
  assert.equal(ps.filter(p=>p.y>chip.y).length,5);
  assert(ps.every(p=>p.y>=chip.y));
});

test('偏移图框与密集单页保留边距和避让间隔',()=>{
  const shifted={minX:-1965,maxX:-865,minY:-880,maxY:-205};
  for(let n=2;n<=20;n++){
    const points=sheetPositions(headers(n),frame);
    assert.equal(points.length,n);
    assert.deepEqual(sheetPositions(headers(n),shifted),points.map(({x,y})=>({x:x-2000,y:y-1000})));
    for(const [i,{x,y}] of points.entries()){
      assert(x>=120&&x<=1020&&y>=180&&y<=680);
      for(const p of points.slice(0,i))assert(Math.abs(p.x-x)>=220||Math.abs(p.y-y)>=160);
    }
  }
});

test('窄图框重排，坏图框和空间不足明确拒绝',()=>{
  const narrow={...frame,maxX:475};
  assert.equal(new Set(sheetPositions(headers(6),narrow).map(p=>p.x)).size,2);
  assert.throws(()=>sheetPositions(headers(9),narrow),/单页/);
  assert.throws(()=>sheetPositions(headers(21),frame),/单页/);
  for(const maxX of [NaN,Infinity,0,45])assert.throws(()=>sheetPositions(headers(2),{...frame,maxX}));
});
