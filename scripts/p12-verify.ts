// Offline audit. Never contacts the model or editor.
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {reviewedKnowledge,f103Goal,checkF103} from '../src/agents/f103.ts';
import {compileCircuit} from '../src/agents/circuit.ts';
import {checkBus} from '../src/agents/bus.ts';
import {sensor,sensorUnused,limits,goal,sensorSource} from '../src/agents/sht40.ts';
import {reviewedSuccessfully} from '../src/agent/workflow-state.ts';
import type {PinNet} from '../src/lceda/schematic-netlist.ts';

const root=process.argv[2];
assert(root);
const read=(name:string)=>JSON.parse(readFileSync(join(root,name+'.json'),'utf8'));
const bus=process.argv[3]==='--i2c';
const request=read('request');
assert.equal(request.goal,bus?goal:f103Goal);
if(bus){
  assert.deepEqual(request.sensor,sensor);
  assert.deepEqual(request.limits,limits);
  assert.equal(request.sensorSource,sensorSource);
}
const count=readdirSync(root).filter(f=>/^attempt-\d+\.json$/.test(f)).length;
assert(count>=1&&count<=4);
for(let i=1;i<count;i++){
  const rejected=read('attempt-'+i);
  assert(rejected.attempt===i&&rejected.issue&&!rejected.accepted);
}
const {response,accepted,attempt}=read('attempt-'+count);
assert(accepted===true&&attempt===count&&response.finishReason==='stop'&&!response.toolCalls.length);
const raw=JSON.parse(response.content.trim().replace(/^```(?:json)?\s*|\s*```$/gi,''));
if(bus)assert.deepEqual(Object.keys(raw),['parts']);
const compiled=bus?checkBus(raw.parts,limits,sensor):compileCircuit(raw,reviewedKnowledge(read('facts')));
assert.deepEqual(read('generated'),compiled);
assert.deepEqual(read('eda/input'),compiled);
const pass=read('eda/pass');
const receipts=readdirSync(join(root,'eda'));
const placements=receipts.filter(f=>f.endsWith('-PLACE.json')).map(f=>read('eda/'+f.slice(0,-5)).r.data);
assert.equal(placements.length,compiled.design.parts.length);
const isolated:string[]=[];
for(const part of compiled.design.parts){
  const actual=placements.find(p=>p.designator===part.ref);
  assert(actual?.componentId&&(actual.lcsc===part.query||actual.deviceName===part.query),part.ref);
  if(bus&&actual.deviceName===sensor.model)isolated.push(...sensorUnused({ref:part.ref,pins:actual.pins}));
  if(!bus&&actual.deviceName==='STM32F103C8T6')checkF103(part.ref,actual.pins,compiled.wiring.nets);
}
const normalize=(nets:PinNet[])=>nets.map(n=>[n.name,[...n.pins].sort()]).sort();
for(const stage of ['saved','reopened']){
  assert.deepEqual(normalize(read('eda/'+stage)),normalize(compiled.wiring.nets));
}
const reviews=receipts.filter(f=>f.endsWith('-SCH_REVIEW.json')).map(f=>parseInt(f));
const last=Math.max(...reviews);
assert(Number.isFinite(last));
const review=read('eda/'+last+'-SCH_REVIEW').r;
assert(review.ok&&reviewedSuccessfully(review.data,'sch',placements.length));
assert.equal(review.data.schematic.pins,compiled.wiring.nets.flatMap(n=>n.pins).length+compiled.wiring.unused.length+isolated.length);
assert(pass.uuid&&pass.uuid===read('eda/1-PROJECT').r.data.projectId);
const sessions=[last,last+1].map(seq=>read('eda/closed-'+seq));
assert(sessions.every(c=>c.uuid===pass.uuid&&c.id)&&sessions[0].id!==sessions[1].id);
console.log({acceptedAttempt:count,parts:placements.length,nets:compiled.wiring.nets.length,
  connected:compiled.wiring.nets.flatMap(n=>n.pins).length,unused:compiled.wiring.unused.length,
  isolated,erc:review.data.schematic.erc,reopened:true});
