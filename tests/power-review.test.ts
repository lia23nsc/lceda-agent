import test from 'node:test';
import assert from 'node:assert/strict';
import {edgeReview} from '../src/agents/power-review.ts';

const outline='%FSLAX45Y45*%\n%MOMM*%\nG01X0Y0D02*\nG01X2000000Y0D01*\nG01X2000000Y-1000000D01*\nG01X0Y-1000000D01*\nG01X0Y0D01*\nM02*';
const table='Designator\tMid X\tMid Y\n"J1"\t"11mm"\t"-2mm"';
test('从最终板框及贴片坐标计算四边距离',()=>{
  assert.deepEqual(edgeReview(outline,table).edgeMm,{left:11,right:9,top:2,bottom:8});
});
test('拒绝非矩形、未闭合、单位不符和不唯一的连接器',()=>{
  for(const bad of [outline.replace('MOMM','MOIN'),outline.replace('X0Y0D01','X1Y0D01'),
    outline.replace('G01','G02'),outline.replace('X0Y-','X1Y-')])
    assert.throws(()=>edgeReview(bad,table));
  for(const bad of [table+'\nJ1\t1mm\t1mm',table.replace('-2mm','2mm'),table.replace('11mm','11mil')])
    assert.throws(()=>edgeReview(outline,bad));
});
