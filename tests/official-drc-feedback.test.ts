import test from 'node:test';
import assert from 'node:assert/strict';
import { describeViolation, fixHintForCode, mapViolationCode } from '../src/lceda/official-drc.ts';

test('官方 DRC 正确显示单位并区分槽孔间距与铺铜孤岛', () => {
  const slot = { errorType: 'Safe Spacing', obj1Type: 'Track', obj2Type: 'Slot Region', minDistance: 0, clearance: 1.2 };
  assert.equal(mapViolationCode(slot), 'DRC_SLOT_CLEARANCE');
  assert.match(describeViolation(slot), /0\.305mm/);
  assert.match(fixHintForCode('DRC_SLOT_CLEARANCE'), /槽孔/);
  assert.equal(mapViolationCode({ errorType: 'No Connection', obj1Type: 'Copper Region(Filled)' }), 'DRC_COPPER_ISLAND');
});
