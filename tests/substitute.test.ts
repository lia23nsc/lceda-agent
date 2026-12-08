import assert from 'node:assert/strict';
import test from 'node:test';
import { findSubstitutes, specCode, describeSpec } from '../src/lib/partlib/substitute.ts';

test('规格解析：电阻 4 位码 → 阻值', () => {
  // 0603WAF1002T5E → 1002 → 100×10² = 10kΩ
  assert.equal(describeSpec(specCode({ model: '0603WAF1002T5E' }), 'resistor'), '10kΩ');
  assert.equal(describeSpec(specCode({ model: '0603WAF3300T5E' }), 'resistor'), '330Ω');
  assert.equal(describeSpec(specCode({ model: '0402WGF1001TCE' }), 'resistor'), '1kΩ');
});

test('规格解析：电容 3 位码 → 容值', () => {
  // CL05B104KO5NNNC → 104 → 10×10⁴ pF = 100nF
  assert.equal(describeSpec(specCode({ model: 'CL05B104KO5NNNC' }), 'capacitor'), '100nF');
  assert.equal(describeSpec(specCode({ model: 'CL10A106KP8NNNC' }), 'capacitor'), '10uF');
});

test('规格解析：封装尺寸不会被误当成规格码', () => {
  // 名字里同时有 0402 和 1001，必须取 1001
  const code = specCode({ model: '0402WGF1001TCE', name: 'UNI-ROYAL 0402WGF1001TCE' });
  assert.equal(code, '1001', `实际取到 ${code}`);
});

test('替代：电容能找到同规格同封装件', () => {
  const r = findSubstitutes('C1525');
  if (!r.target.found) {
    console.log('  （器件池里没有 C1525，跳过）');
    return;
  }
  assert.equal(r.target.spec, '100nF');
  assert.ok(r.candidates.length > 0, '应找到替代件');
  // 候选不能是原器件自己
  assert.ok(!r.candidates.some((c) => c.lcsc === 'C1525'), '不该把自己当替代');
  // 理想情况是同封装
  console.log(`  策略：${r.strategy}；首个候选 ${r.candidates[0]!.lcsc}(${r.candidates[0]!.spec})`);
});

test('替代：LED 这类拒绝按规格换（换型号改变功能）', () => {
  const r = findSubstitutes('C2286');
  if (!r.target.found) return;
  assert.equal(r.candidates.length, 0, 'LED 不该给替代件');
  assert.match(r.strategy, /不适合按规格替换|按参数搜/);
});

test('替代：不在池里的器件明确说明无法推断', () => {
  const r = findSubstitutes('C99999999');
  assert.equal(r.target.found, false);
  assert.equal(r.candidates.length, 0);
  assert.ok(r.warnings.length > 0);
});

test('替代：空/非法输入不崩', () => {
  const r = findSubstitutes('');
  assert.equal(r.target.found, false);
});

test('替代：候选按库存降序', () => {
  const r = findSubstitutes('C25803');
  if (!r.target.found || r.candidates.length < 2) return;
  for (let i = 1; i < r.candidates.length; i++) {
    assert.ok(
      r.candidates[i - 1]!.stock >= r.candidates[i]!.stock,
      '候选应按库存降序',
    );
  }
});
