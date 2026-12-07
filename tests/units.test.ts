import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mmToUnit, unitToMm, SCH_UNIT_MM, PCB_UNIT_MM } from '../src/ir/units.ts';

test('原理图族：1 unit = 0.01 inch = 0.254 mm', () => {
  assert.equal(SCH_UNIT_MM, 0.254);
  assert.ok(Math.abs(mmToUnit(0.254, 'SCH') - 1) < 1e-9);
  assert.ok(Math.abs(unitToMm(1, 'SCH') - 0.254) < 1e-9);
  // 2.54mm = 100 unit（0.1 inch）
  assert.ok(Math.abs(mmToUnit(2.54, 'SCH') - 10) < 1e-9);
  // 100mil 栅格 = 2.54mm
  assert.ok(Math.abs(mmToUnit(2.54, 'SCH') - 10) < 1e-9);
});

test('PCB 族：1 unit = 1 mil = 0.0254 mm —— 与原理图差 10 倍', () => {
  assert.equal(PCB_UNIT_MM, 0.0254);
  assert.ok(Math.abs(mmToUnit(0.0254, 'PCB') - 1) < 1e-9);
  assert.ok(Math.abs(unitToMm(1, 'PCB') - 0.0254) < 1e-9);
  // 1mm 在 PCB 族是 39.3701 unit（R-11 的守卫断言）
  assert.ok(Math.abs(mmToUnit(1, 'PCB') - 39.37007874015748) < 1e-9);
  // 同一 mm 值在两族里的 unit 数相差 10 倍
  assert.ok(Math.abs(mmToUnit(10, 'PCB') / mmToUnit(10, 'SCH') - 10) < 1e-9);
});

test('往返换算无损', () => {
  for (const mm of [0, 0.1, 1, 2.54, 12.7, 100, 160.5]) {
    for (const fam of ['SCH', 'PCB'] as const) {
      assert.ok(Math.abs(unitToMm(mmToUnit(mm, fam), fam) - mm) < 1e-9, `${mm}mm ${fam}`);
    }
  }
});

test('默认族为原理图族（防误用）', () => {
  assert.equal(mmToUnit(0.254), mmToUnit(0.254, 'SCH'));
});
