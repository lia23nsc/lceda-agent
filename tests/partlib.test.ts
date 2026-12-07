import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  unitPriceAt,
  lineCostAt,
  checkTierMonotonic,
  suggestBetterTier,
  addMoney,
  formatMoney,
  type PriceTier,
} from '../src/lib/partlib/types.ts';
import { convert, fxFromEnv, costBom, type ResolvedPrice } from '../src/lib/partlib/resolve.ts';
import { parseManualCsv, parseManualJson } from '../src/lib/partlib/manual.ts';

const tiers: PriceTier[] = [
  { qty: 1, unit: { amount: 1.4605, currency: 'USD' } },
  { qty: 10, unit: { amount: 1.262, currency: 'USD' } },
  { qty: 30, unit: { amount: 1.1215, currency: 'USD' } },
  { qty: 250, unit: { amount: 0.9941, currency: 'USD' } },
];

test('按采购量落档：取 qty ≤ 采购量中最大的档', () => {
  assert.equal(unitPriceAt(tiers, 1)!.amount, 1.4605);
  assert.equal(unitPriceAt(tiers, 9)!.amount, 1.4605);
  assert.equal(unitPriceAt(tiers, 10)!.amount, 1.262);
  assert.equal(unitPriceAt(tiers, 100)!.amount, 1.1215);
  assert.equal(unitPriceAt(tiers, 250)!.amount, 0.9941);
  assert.equal(unitPriceAt(tiers, 10000)!.amount, 0.9941);
});

test('采购量低于最小档时按最小档计价', () => {
  const onlyBulk: PriceTier[] = [{ qty: 100, unit: { amount: 2, currency: 'CNY' } }];
  assert.equal(unitPriceAt(onlyBulk, 1)!.amount, 2);
  assert.equal(lineCostAt(onlyBulk, 1)!.amount, 2);
});

test('空阶梯返回 null，不抛异常', () => {
  assert.equal(unitPriceAt([], 1), null);
  assert.equal(lineCostAt([], 1), null);
});

test('阶梯单调性检查能抓出「买得多更贵」', () => {
  const bad: PriceTier[] = [
    { qty: 1, unit: { amount: 1, currency: 'CNY' } },
    { qty: 10, unit: { amount: 1.2, currency: 'CNY' } },
  ];
  const problems = checkTierMonotonic(bad);
  assert.ok(problems.some((p) => p.includes('非单调')));
});

test('跳档建议：买 100 比买 250 贵时提示加量', () => {
  const t: PriceTier[] = [
    { qty: 1, unit: { amount: 14.18, currency: 'CNY' } },
    { qty: 250, unit: { amount: 5.51, currency: 'CNY' } },
  ];
  const s = suggestBetterTier(t, 100);
  assert.ok(s, '应给出加量建议');
  assert.equal(s!.recommendedQty, 250);
  assert.ok(s!.upsizedLineCost.amount < s!.currentLineCost.amount);
  assert.equal(s!.extraQty, 150);
  // 买 250 时没有更优档位
  assert.equal(suggestBetterTier(t, 250), null);
});

test('不同币种不能直接相加', () => {
  assert.throws(() => addMoney({ amount: 1, currency: 'CNY' }, { amount: 1, currency: 'USD' }), /不同币种/);
});

test('金额格式化固定 4 位', () => {
  assert.equal(formatMoney({ amount: 13.84, currency: 'CNY' }), '¥13.8400');
  assert.equal(formatMoney({ amount: 2.4, currency: 'USD' }), '$2.4000');
});

test('汇率折算保留 6 位小数，不产生浮点尾巴', () => {
  const fx = { usdToCny: 7.1, note: 'test', updatedAt: '2026-12-05T00:00:00Z' };
  const m = convert({ amount: 1.4605, currency: 'USD' }, 'CNY', fx);
  assert.equal(m!.currency, 'CNY');
  assert.equal(m!.amount, 10.36955);
  assert.equal(convert({ amount: 1, currency: 'CNY' }, 'CNY', fx)!.amount, 1);
});

test('没有汇率时拒绝折算，不猜默认值', () => {
  assert.equal(convert({ amount: 1, currency: 'USD' }, 'CNY', null), null);
});

test('汇率从环境变量读取', () => {
  const prev = process.env.WISH_USD_CNY;
  process.env.WISH_USD_CNY = '7.25';
  assert.equal(fxFromEnv()!.usdToCny, 7.25);
  process.env.WISH_USD_CNY = 'abc';
  assert.equal(fxFromEnv(), null);
  if (prev === undefined) delete process.env.WISH_USD_CNY;
  else process.env.WISH_USD_CNY = prev;
});

test('手工 CSV：带表头、带币种、带库存', () => {
  const csv = `lcsc,qty,unitPrice,currency,stock
C8734,1,14.18,CNY,16885
C8734,250,5.51,CNY,16885
C12345,1,¥0.42,CNY,45210`;
  const { quotes, errors } = parseManualCsv(csv);
  assert.deepEqual(errors, []);
  const q = quotes.get('C8734')!;
  assert.equal(q.currency, 'CNY');
  assert.equal(q.region, 'cn');
  assert.equal(q.tiers.length, 2);
  assert.equal(q.stock, 16885);
  assert.equal(quotes.get('C12345')!.tiers[0]!.unit.amount, 0.42);
});

test('手工 CSV：没有币种且未给默认值时拒绝，不默认 CNY', () => {
  const { quotes, errors } = parseManualCsv('C8734,1,14.18');
  assert.equal(quotes.size, 0);
  assert.ok(errors.some((e) => e.includes('未能确定币种')));
});

test('手工 CSV：显式给默认币种可以接受', () => {
  const { quotes, errors } = parseManualCsv('C8734,1,14.18', 'CNY');
  assert.deepEqual(errors, []);
  assert.equal(quotes.get('C8734')!.currency, 'CNY');
});

test('手工 CSV：非法 C 码与非法数量会被逐行报错', () => {
  const { errors } = parseManualCsv('X123,1,1,CNY\nC8734,abc,1,CNY');
  assert.equal(errors.length, 2);
});

test('手工 JSON：正常解析', () => {
  const json = JSON.stringify({
    C8734: { currency: 'CNY', stock: 16885, tiers: [[1, 14.18], [250, 5.51]] },
  });
  const { quotes, errors } = parseManualJson(json);
  assert.deepEqual(errors, []);
  assert.equal(quotes.get('C8734')!.tiers.length, 2);
});

test('成本汇总：同币种相加正确', () => {
  const prices = new Map<string, ResolvedPrice>();
  const mk = (lcsc: string, unit: number): ResolvedPrice => ({
    lcsc,
    converted: false,
    tiersIn: 'CNY',
    notes: [],
    quote: {
      lcsc,
      region: 'cn',
      currency: 'CNY',
      tiers: [{ qty: 1, unit: { amount: unit, currency: 'CNY' } }],
      moq: 1,
      stock: 100,
      source: 'manual-csv',
      fetchedAt: '2026-12-05T00:00:00Z',
      freshness: 'manual',
      warnings: [],
    },
  });
  prices.set('C8734', mk('C8734', 10));
  prices.set('C12345', mk('C12345', 0.5));

  const result = costBom(
    [
      { lcsc: 'C8734', refdes: ['U1'], qty: 2 },
      { lcsc: 'C12345', refdes: ['U2'], qty: 3 },
    ],
    prices,
    'CNY',
  );
  assert.equal(result.materials.amount, 2 * 10 + 3 * 0.5);
  assert.equal(result.missing.length, 0);
});

test('成本汇总：混币直接报错，不静默相加', () => {
  const prices = new Map<string, ResolvedPrice>();
  prices.set('C8734', {
    lcsc: 'C8734',
    converted: false,
    tiersIn: 'USD',
    notes: [],
    quote: {
      lcsc: 'C8734',
      region: 'intl',
      currency: 'USD',
      tiers: [{ qty: 1, unit: { amount: 1, currency: 'USD' } }],
      moq: 1,
      stock: 1,
      source: 'lcsc-api',
      fetchedAt: '2026-12-05T00:00:00Z',
      freshness: 'fresh',
      warnings: [],
    },
  });
  assert.throws(() => costBom([{ lcsc: 'C8734', refdes: [], qty: 1 }], prices, 'CNY'), /币种不一致/);
});

test('成本汇总：缺价料号进 missing，不静默按 0 计', () => {
  const result = costBom([{ lcsc: 'C99999', refdes: [], qty: 1 }], new Map(), 'CNY');
  assert.deepEqual(result.missing, ['C99999']);
  assert.equal(result.materials.amount, 0);
});
