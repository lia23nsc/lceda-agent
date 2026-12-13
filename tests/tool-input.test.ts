import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolRegistry, validateInput } from '../src/agent/session.ts';
import { coerceNets, edaWiring } from '../src/tools/eda.ts';
import { createRegistry } from '../src/tools/index.ts';
import type { JsonSchema, ToolContext } from '../src/agent/types.ts';

const emptyContext = {
  session: { state: { design: null } },
  log: () => {},
} as unknown as ToolContext;

const nestedSchema: JsonSchema = {
  type: 'object',
  properties: {
    formats: {
      type: 'array',
      items: { type: 'string', enum: ['gerber', 'bom', 'pickplace', 'netlist'] },
    },
    nets: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          pins: { type: 'array', items: { type: 'string' } },
        },
        required: ['name', 'pins'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

test('枚举数组逐项校验并报告具体下标', () => {
  const errors = validateInput(nestedSchema, { formats: ['gerber', 'bad'] });
  assert.ok(errors.some((error) => error.includes('formats[1]')), errors.join('; '));
});

test('嵌套数组中的数字引脚被拦截', () => {
  const errors = validateInput(nestedSchema, {
    nets: [{ name: 'GND', pins: ['R1.2', 7] }],
  });
  assert.ok(errors.some((error) => error.includes('nets[0].pins[1]')), errors.join('; '));
});

test('只有 additionalProperties:false 才拒绝额外字段', () => {
  const strict = validateInput(nestedSchema, { nets: [], extra: true });
  assert.ok(strict.some((error) => error.includes('extra')));

  const permissive = validateInput({
    type: 'object',
    properties: { nets: { type: 'array', items: { type: 'object' } } },
  }, { nets: [], extra: true });
  assert.deepEqual(permissive, []);
});

test('必填字段必须是对象自身属性，不能被原型继承绕过', () => {
  const inherited = Object.create({ name: 'GND' }) as Record<string, unknown>;
  inherited.pins = ['U1.1'];
  const errors = validateInput(nestedSchema, { nets: [inherited] });
  assert.ok(errors.some((error) => error.includes('nets[0].name')), errors.join('; '));
});

test('数字校验拒绝 NaN 和无穷值', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const errors = validateInput({ type: 'number' }, value);
    assert.ok(errors.some((error) => error.includes('有限数字')), String(value));
  }
});

test('注册表在调用 handler 前拦截非法嵌套参数', async () => {
  const registry = new ToolRegistry();
  let calls = 0;
  registry.register({
    name: 'fake_nested',
    title: '嵌套校验替身',
    description: 'record handler calls',
    inputSchema: nestedSchema,
    idempotent: false,
    implemented: true,
    handler: async () => {
      calls++;
      return { ok: true, data: {} };
    },
  });

  const bad = await registry.call('fake_nested', { formats: ['gerber', 'bad'] }, emptyContext);
  assert.equal(bad.ok, false);
  assert.equal(bad.ok === false && bad.error.code, 'INVALID_INPUT');
  assert.equal(calls, 0);

  const good = await registry.call('fake_nested', { formats: ['gerber'], nets: [] }, emptyContext);
  assert.equal(good.ok, true);
  assert.equal(calls, 1);
});

test('当前 eda_fab 输入结构能拦截非法 format', () => {
  const schema = createRegistry().get('eda_fab')!.inputSchema;
  const errors = validateInput(schema, { formats: ['gerber', 'bad'] });
  assert.ok(errors.some((error) => error.includes('formats[1]')), errors.join('; '));
});

test('eda_wiring 对规范数组、netList 和 __raw 使用同一项校验', async () => {
  const inputs = [
    { nets: [{ name: 'GND', pins: ['R1.2', 7] }] },
    { netList: [{ name: 'GND', pins: ['R1.2', 7] }] },
    { __raw: JSON.stringify({ nets: [{ name: 'GND', pins: ['R1.2', 7] }] }) },
  ];
  for (const input of inputs) {
    const result = await edaWiring(input as never, emptyContext);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.error.code, 'INVALID_INPUT');
    assert.match(result.ok === false ? result.error.message : '', /pins\[1\]/);
  }
});

test('归一化后的合法网络能通过结构校验，再进入上下文检查', async () => {
  const input = { nets: [{ name: 'GND', pins: ['R1.2', 'J1.B12'] }] };
  assert.deepEqual(coerceNets(input), input.nets);
  const result = await edaWiring(input, emptyContext);
  assert.equal(result.ok, false);
  assert.notEqual(result.ok === false && result.error.code, 'INVALID_INPUT');
  assert.match(result.ok === false ? result.error.message : '', /工程上下文/);
});

test('顶层数组不是注册表 schema 的合法对象输入', async () => {
  const reg = createRegistry();
  const result = await reg.call('eda_wiring', [{ name: 'GND', pins: ['R1.2'] }], emptyContext);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.error.code, 'INVALID_INPUT');
});
