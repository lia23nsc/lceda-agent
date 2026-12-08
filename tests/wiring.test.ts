import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWiring, inferPinType, buildPinDigest, planWiring, type PlacedPart } from '../src/agents/wirer.ts';
import { emitWiring, absolutePin } from '../src/kernel/emitter/wiring.ts';
import { supplementPassives, SUPPLEMENT_RULES } from '../src/agents/supplement.ts';
import type { LocalPart } from '../src/lib/partlib/local-lib.ts';
import type { PooledPart } from '../src/lib/partlib/part-pool.ts';
import type { ProductSpec } from '../src/ir/spec.ts';
import { ProjectFile } from '../src/lib/eprj3/doc.ts';
import { validateSourceText } from '../src/lib/eprj3/validate.ts';

function part(lcsc: string, title: string, pins: Array<[string, string, string]>): LocalPart {
  return {
    lcsc,
    text: '',
    symbolUuid: `sym-${lcsc}`,
    partId: `part-${lcsc}`,
    footprintUuid: `fp-${lcsc}`,
    deviceUuid: `dev-${lcsc}`,
    title,
    package: 'SOP-8',
    pins: pins.map(([number, name, type], i) => ({ number, name, type, x: -80 + i * 10, y: 10 })),
  };
}

const mcu = part('C1', 'CH32V003', [
  ['1', 'VDD', 'UNDEFINED'],
  ['2', 'VSS', 'UNDEFINED'],
  ['3', 'PA1', 'UNDEFINED'],
  ['4', 'NRST', 'UNDEFINED'],
  ['5', 'PA2', 'UNDEFINED'],
  ['6', 'PA3', 'UNDEFINED'],
]);
const ldo = part('C2', 'ME6211', [
  ['1', 'VIN', 'UNDEFINED'],
  ['2', 'VSS', 'UNDEFINED'],
  ['3', 'VOUT', 'UNDEFINED'],
]);
const led = part('C3', 'LED-0805', [
  ['1', 'A', 'UNDEFINED'],
  ['2', 'K', 'UNDEFINED'],
]);

const placed: PlacedPart[] = [
  { refdes: 'U1', lcsc: 'C1', part: mcu, functionId: 'f-mcu' },
  { refdes: 'U2', lcsc: 'C2', part: ldo, functionId: 'f-power' },
  { refdes: 'D1', lcsc: 'C3', part: led, functionId: 'f-led' },
];

// ---------------------------------------------------------------------------
// 引脚类型推断
// ---------------------------------------------------------------------------

test('引脚类型推断：电源与地靠命名识别', () => {
  assert.equal(inferPinType('VDD', 'UNDEFINED'), 'POWER');
  assert.equal(inferPinType('VCC', 'UNDEFINED'), 'POWER');
  assert.equal(inferPinType('VSS', 'UNDEFINED'), 'GROUND');
  assert.equal(inferPinType('GND', 'UNDEFINED'), 'GROUND');
  assert.equal(inferPinType('NRST', 'UNDEFINED'), 'INPUT');
  assert.equal(inferPinType('SDA', 'UNDEFINED'), 'BIDIRECTIONAL');
  assert.equal(inferPinType('PA1', 'UNDEFINED'), 'PASSIVE');
});

test('引脚类型推断：已有类型时不覆盖', () => {
  assert.equal(inferPinType('VDD', 'OUTPUT'), 'OUTPUT');
});

test('引脚摘要含推断后的类型', () => {
  const spec = { functions: [{ id: 'f-mcu', name: '主控', blockKind: 'mcu' }] } as unknown as ProductSpec;
  const digest = buildPinDigest([placed[0]!], spec);
  assert.match(digest, /U1 = CH32V003/);
  assert.match(digest, /VDD\/POWER/);
  assert.match(digest, /VSS\/GROUND/);
});

// ---------------------------------------------------------------------------
// 连线校验
// ---------------------------------------------------------------------------

test('合法方案：电源、地、信号各一条', () => {
  const raw = {
    nets: [
      { name: 'VCC_3V3', pins: ['U2.3', 'U1.1'] },
      { name: 'GND', pins: ['U2.2', 'U1.2'] },
      { name: 'LED_A', pins: ['U1.3', 'D1.1'] },
    ],
  };
  const { plan, issues } = validateWiring(raw, placed);
  assert.ok(plan, `应通过，问题：${issues.join('; ')}`);
  assert.equal(plan!.nets.length, 3);
});

test('拒绝不存在的引脚', () => {
  const raw = { nets: [{ name: 'X', pins: ['U1.1', 'U9.9'] }] };
  const { plan, issues } = validateWiring(raw, placed);
  assert.equal(plan, null);
  assert.ok(issues.some((i) => i.includes('不存在的引脚')));
});

test('拒绝一个引脚被多个网络引用', () => {
  const raw = {
    nets: [
      { name: 'A', pins: ['U1.1', 'U2.3'] },
      { name: 'B', pins: ['U1.1', 'U1.2'] },
    ],
  };
  const { plan, issues } = validateWiring(raw, placed);
  assert.equal(plan, null);
  assert.ok(issues.some((i) => i.includes('被多个网络引用')));
});

test('拒绝电源与地同网', () => {
  const raw = { nets: [{ name: 'BAD', pins: ['U1.1', 'U1.2'] }] }; // VDD 与 VSS
  const { plan, issues } = validateWiring(raw, placed);
  assert.equal(plan, null);
  assert.ok(issues.some((i) => i.includes('电源与地')));
});

test('拒绝两个输出脚直连', () => {
  const a = part('C9', 'A', [['1', 'OUT', 'OUTPUT']]);
  const b = part('C10', 'B', [['1', 'OUT', 'OUTPUT']]);
  const ps: PlacedPart[] = [
    { refdes: 'U5', lcsc: 'C9', part: a, functionId: 'f' },
    { refdes: 'U6', lcsc: 'C10', part: b, functionId: 'f' },
  ];
  const { plan, issues } = validateWiring({ nets: [{ name: 'SIG', pins: ['U5.1', 'U6.1'] }] }, ps);
  assert.equal(plan, null);
  assert.ok(issues.some((i) => i.includes('输出脚直连')));
});

test('单引脚网络不阻断（电源入口合法），只记提示', () => {
  const raw = { nets: [{ name: 'VBUS', pins: ['U2.1'] }] };
  const { plan } = validateWiring(raw, placed);
  assert.ok(plan, '单引脚电源网络不应阻断');
});

test('网络名重复被拒', () => {
  const raw = {
    nets: [
      { name: 'X', pins: ['U1.1', 'U2.3'] },
      { name: 'X', pins: ['U1.2', 'U2.2'] },
    ],
  };
  const { plan, issues } = validateWiring(raw, placed);
  assert.equal(plan, null);
  assert.ok(issues.some((i) => i.includes('网络名重复')));
});

// ---------------------------------------------------------------------------
// 连线几何
// ---------------------------------------------------------------------------

test('引脚绝对坐标 = 元件位置 + 符号内相对坐标', () => {
  const p = absolutePin({ refdes: 'U1', xUnit: 100, yUnit: -100 }, { number: '1', x: -80, y: 10 });
  assert.equal(p.ref, 'U1.1');
  assert.equal(p.x, 20);
  assert.equal(p.y, -90);
});

test('连线生成：每个网络一个 WIRE 组 + 若干 LINE + NET 标签', () => {
  const file = new ProjectFile('1f0f511a4641034c', 1700000000000);
  file.doc('SCH_PAGE', '0b0e6bfb6db44780', (d) => {
    d.meta({ schematic: '1444403ebdc6150b', title: 'P', source: '', zIndex: 0 });
    d.canvas({ originX: 0, originY: 0 });
    emitWiring(d, 'sheet1', [
      {
        name: 'VCC',
        pins: [
          { ref: 'U1.1', x: 0, y: 0 },
          { ref: 'U2.3', x: 100, y: 0 },
          { ref: 'C1.1', x: 50, y: 30 },
        ],
      },
    ]);
  });
  const text = file.text();
  assert.match(text, /"type":"WIRE"/);
  assert.match(text, /"type":"LINE"/);
  assert.match(text, /"key":"NET"/);
  assert.match(text, /VCC/);
  const r = validateSourceText(text);
  assert.equal(r.ok, true, `生成结果应通过校验：${r.diagnostics.map((d) => d.code).join(',')}`);
});

test('连线：单引脚网络也画引出线并贴标签（否则网络名会丢）', () => {
  const file = new ProjectFile('1f0f511a4641034c', 1700000000000);
  let res: { wires: number; segments: number; skipped: string[] } | null = null;
  const text = (() => {
    file.doc('SCH_PAGE', '0b0e6bfb6db44781', (d) => {
      d.meta({ schematic: '1444403ebdc6150b', title: 'P', source: '', zIndex: 0 });
      d.canvas({ originX: 0, originY: 0 });
      const r = emitWiring(d, 'sheet1', [{ name: 'VBUS_5V', pins: [{ ref: 'U1.1', x: 0, y: 0 }] }]);
      res = { wires: r.wires, segments: r.segments, skipped: r.skipped };
    });
    return file.text();
  })();

  assert.ok(res, 'emitWiring 应被调用');
  // 不再是"跳过"——单引脚网络要建 WIRE + 引出线 + 标签
  assert.equal(res!.skipped.filter((s) => s.includes('引脚不足')).length, 0, '不应再跳过单引脚网络');
  assert.equal(res!.wires, 1, '应建一个 WIRE');
  assert.equal(res!.segments, 1, '应有引出线段');
  assert.ok(text.includes('"value":"VBUS_5V"'), '应写入网络标签');
});

test('连线：0 引脚网络跳过并说明', () => {
  const file = new ProjectFile('1f0f511a4641034c', 1700000000000);
  let skipped: string[] = [];
  file.doc('SCH_PAGE', '0b0e6bfb6db44781', (d) => {
    d.meta({ schematic: '1444403ebdc6150b', title: 'P', source: '', zIndex: 0 });
    d.canvas({ originX: 0, originY: 0 });
    const r = emitWiring(d, 'sheet1', [{ name: 'EMPTY', pins: [] }]);
    skipped = r.skipped;
  });
  assert.ok(skipped.some((s) => s.includes('没有引脚')));
});

// ---------------------------------------------------------------------------
// 配套无源件
// ---------------------------------------------------------------------------

function pooled(lcsc: string, category: string, name: string): PooledPart {
  return {
    lcsc, model: name, name, brand: '', package: '0603', stock: 10000,
    category, description: name, tiers: [], source: 'base', freeLoading: true,
  };
}

const pool: PooledPart[] = [
  pooled('C100', 'capacitor', '100nF 50V X7R 0603'),
  pooled('C101', 'capacitor', '10uF 16V X5R 0805'),
  pooled('R100', 'resistor', '1kΩ ±1% 0603'),
  pooled('R101', 'resistor', '10kΩ ±1% 0603'),
];

test('补齐规则：有源 IC 需要去耦电容', () => {
  const { supplements } = supplementPassives([{ refdes: 'U1', lcsc: 'C1', part: mcu }], pool);
  assert.ok(supplements.some((s) => s.lcsc === 'C100'), '应补 100nF 去耦');
  assert.ok(supplements.some((s) => s.lcsc === 'C101'), '应补 10uF 储能');
});

test('补齐规则：LED 需要限流电阻', () => {
  const { supplements } = supplementPassives([{ refdes: 'D1', lcsc: 'C3', part: led }], pool);
  assert.ok(supplements.some((s) => s.lcsc === 'R100'));
});

test('补齐规则：已有同类件时不重复补', () => {
  const withCap = [pool[0]!]; // 已有 100nF
  const { supplements } = supplementPassives(
    [
      { refdes: 'U1', lcsc: 'C1', part: mcu },
      { refdes: 'C9', lcsc: 'C100', part: mcu },
    ],
    withCap,
  );
  assert.equal(supplements.filter((s) => s.lcsc === 'C100').length, 0);
});

test('补齐规则：池子里没有规格时明确报告 unmet', () => {
  const { unmet } = supplementPassives([{ refdes: 'U1', lcsc: 'C1', part: mcu }], []);
  assert.ok(unmet.length > 0);
});

test('补齐规则表至少覆盖去耦/限流/上拉', () => {
  const ids = SUPPLEMENT_RULES.map((r) => r.id);
  assert.ok(ids.includes('decoupling'));
  assert.ok(ids.includes('led-limit'));
  assert.ok(ids.includes('pullup'));
});

// ---------------------------------------------------------------------------
// 电安全：只声明部分引脚会拆掉已有连接
// ---------------------------------------------------------------------------

test('连线：eda_wiring 拒绝缩小已有网络的声明', async () => {
  // 这条防的是实测事故：agent 换完器件后只声明 VBUS_5V:[C1.1]，
  // eda_wiring 会重画该网络在本页全部走线 → U1.1/U1.3 被断开，整图坏掉。
  const { edaWiring } = await import('../src/tools/eda.ts');
  const ctx = {
    session: {
      state: {
        design: {
          eda: {
            sessionId: 'fake',
            projectId: 'p',
            schematicName: 'S',
            pageName: 'P1',
            intent: {
              nets: [
                { name: 'VBUS_5V', pins: ['U1.1', 'C1.1', 'U1.3'] },
                { name: 'GND', pins: ['U1.2', 'C1.2', 'C2.2'] },
              ],
              unresolved: 0,
              declaredAt: '',
              unresolvedPins: [],
            },
          },
        },
      },
    },
  };
  const r = await edaWiring({ nets: [{ name: 'VBUS_5V', pins: ['C1.1'] }] }, ctx as never);
  assert.equal(r.ok, false, '应拒绝');
  assert.equal(r.error?.code, 'WIRING_WOULD_BREAK_NET');
  assert.match(String(r.error?.message), /U1\.1|U1\.3/, '应指出漏了哪些引脚');
});

test('连线：声明完整成员时不会被拦', async () => {
  const { edaWiring } = await import('../src/tools/eda.ts');
  const ctx = {
    session: {
      state: {
        design: {
          eda: {
            sessionId: 'fake',
            projectId: 'p',
            schematicName: 'S',
            pageName: 'P1',
            intent: { nets: [{ name: 'VBUS_5V', pins: ['U1.1', 'C1.1'] }], unresolved: 0, declaredAt: '', unresolvedPins: [] },
          },
        },
      },
    },
  };
  // 完整声明 → 不应被 WIRING_WOULD_BREAK_NET 拦住（会往下走去真的画线，这里只验证不拦）
  const r = await edaWiring({ nets: [{ name: 'VBUS_5V', pins: ['U1.1', 'C1.1'] }] }, ctx as never);
  assert.notEqual(r.error?.code, 'WIRING_WOULD_BREAK_NET');
});
