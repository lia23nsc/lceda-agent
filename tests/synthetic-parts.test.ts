import test from 'node:test';
import assert from 'node:assert/strict';
import {fixturePads} from './fixtures/synthetic-parts.ts';
import {auditPads} from '../src/lceda/footprint-audit.ts';
import {inspectExits} from '../src/kernel/layout/pad-exits.ts';

const counts={resistor:2,capacitor:2,regulator:3,connector:6,mcu:64,qfn:32,bga:64};
for(const kind of Object.keys(counts) as (keyof typeof counts)[]){
  test('自制几何夹具 '+kind+' 正交、斜出、缺线及重叠',()=>{
    const pads=fixturePads(kind);
    assert.equal(pads.length,counts[kind]);
    assert.equal(auditPads(pads).verdict,'ok');
    const lines=pads.map(p=>({net:p.net,layer:1,x1:p.x,y1:p.y,x2:p.x+10,y2:p.y}));
    assert.equal(inspectExits(pads,lines).checked,pads.length);
    lines[0]!.y2+=10;
    lines.pop();
    const report=inspectExits(pads,lines);
    assert.equal(report.diagonal.length,1);
    assert.equal(report.unknown,1);
    pads[1]!.x=pads[0]!.x+1;
    pads[1]!.y=pads[0]!.y;
    assert.equal(auditPads(pads).verdict,'overlap');
  });
}
