import { test } from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  loadBaseLibrary,
  type BaseLibrary,
  filterByCategory,
  filterByPackage,
  isBasePart,
  findByCode,
  categoryStats,
  coverage,
  priceAt,
} from '../src/lib/partlib/base-lib.ts';

const lib:BaseLibrary={source:'synthetic',fetchedAt:'2026-01-01',total:351,
  parts:Array.from({length:351},(_,i)=>({
    lcsc:'C'+(800000000+i),model:'fixture-'+i,name:'test',brand:'mock',package:'0603',
    category:i<200?'Chip Resistor':'MLCC',stock:i,moq:1,attributes:{},
    tiers:[1,10].map(qty=>({qty,unit:{amount:1/qty,currency:'USD' as const}}))
  }))};

test('合成基础库数量一致', () => {
  const dir=mkdtempSync(join(tmpdir(),'wish-base-'));
  const file=join(dir,'synthetic.json');
  writeFileSync(file,JSON.stringify(lib));
  try { assert.deepEqual(loadBaseLibrary(file),lib); }
  finally { unlinkSync(file); rmdirSync(dir); }
  assert.equal(lib!.total, 351);
  assert.equal(lib!.parts.length, 351);
});

test('分类分布：被动件占绝大多数（电阻 + MLCC）', () => {
  const stats = categoryStats(lib!);
  const resistor = stats.find((s) => s.category.includes('Chip Resistor'));
  const mlcc = stats.find((s) => s.category.includes('MLCC'));
  assert.ok(resistor && resistor.count > 150, `电阻应有 150+，实际 ${resistor?.count}`);
  assert.ok(mlcc && mlcc.count > 80, `MLCC 应有 80+，实际 ${mlcc?.count}`);
  const passive = (resistor?.count ?? 0) + (mlcc?.count ?? 0);
  assert.ok(passive / 351 > 0.7, '被动件应占 70% 以上');
});

test('按分类筛选：0603 电阻', () => {
  const hits = filterByCategory(lib!, 'Chip Resistor');
  assert.ok(hits.length > 100);
  assert.ok(hits.every((p) => p.category.includes('Chip Resistor')));
});

test('按封装筛选：0603', () => {
  const hits = filterByPackage(lib!, '0603');
  assert.ok(hits.length > 0);
  assert.ok(hits.every((p) => p.package.toLowerCase().includes('0603')));
});

test('按 C 码查找与判定', () => {
  const sample = lib!.parts[0]!;
  assert.ok(isBasePart(lib!, sample.lcsc));
  assert.equal(findByCode(lib!, sample.lcsc)?.lcsc, sample.lcsc);
  assert.equal(isBasePart(lib!, 'C999999999'), false);
  assert.equal(findByCode(lib!, 'C999999999'), null);
});

test('每个器件都有价格阶梯与库存字段', () => {
  for (const p of lib!.parts) {
    assert.ok(Array.isArray(p.tiers), `${p.lcsc} 缺 tiers`);
    assert.ok(typeof p.stock === 'number', `${p.lcsc} stock 不是数字`);
    assert.match(p.lcsc, /^C\d+$/);
  }
});

test('价格阶梯单调不增（抽样 30 个）', () => {
  for (const p of lib!.parts.slice(0, 30)) {
    if (p.tiers.length < 2) continue;
    const sorted = [...p.tiers].sort((a, b) => a.qty - b.qty);
    for (let i = 1; i < sorted.length; i++) {
      assert.ok(
        sorted[i]!.unit.amount <= sorted[i - 1]!.unit.amount + 1e-9,
        `${p.lcsc} 阶梯非单调：${sorted[i - 1]!.qty}→${sorted[i]!.qty}`,
      );
    }
  }
});

test('价格取值：按数量落档', () => {
  const withTiers = lib!.parts.find((p) => p.tiers.length >= 2);
  assert.ok(withTiers);
  const p = withTiers!;
  const q1 = priceAt(p, p.tiers[0]!.qty);
  const q2 = priceAt(p, p.tiers[1]!.qty);
  assert.ok(q1 !== null && q2 !== null);
  assert.ok(q2! <= q1!, '大批量单价应不高于小批量');
});

test('覆盖度评估：基础库几乎没有 MCU', () => {
  const report = coverage(lib!, ['Chip Resistor', 'MLCC', 'Microcontroller', 'Voltage Regulators']);
  const mcu = report.find((r) => r.need === 'Microcontroller');
  assert.ok(mcu && mcu.hits === 0, '此夹具不含 MCU');
  assert.ok(report.find((r) => r.need === 'Chip Resistor')!.enough);
});
