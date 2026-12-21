import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wishToSpec, extractJson } from '../src/agents/wisher.ts';
import { DeepSeekProvider } from '../src/agents/deepseek.ts';
import type { LlmMessage, LlmProvider, LlmResponse, ToolSpec } from '../src/agent/types.ts';

/** 按预设序列返回文本的假 provider */
class FakeProvider implements LlmProvider {
  readonly id = 'fake';
  private i = 0;
  calls: LlmMessage[][] = [];
  private readonly replies: string[];
  constructor(replies: string[]) {
    this.replies = replies;
  }
  async complete(messages: LlmMessage[]): Promise<LlmResponse> {
    this.calls.push(messages);
    const text = this.replies[this.i++] ?? '';
    return { content: text, toolCalls: [], finishReason: 'stop' };
  }
}

const VALID_SPEC = {
  version: '0.1.0-draft',
  id: 'usb-lamp',
  name: 'USB-C 氛围灯',
  summary: '一句话概述',
  functions: [
    { id: 'f-power', name: '受电', blockKind: 'usb', description: '', required: true },
  ],
  metrics: [
    { id: 'm-vin', name: 'input_voltage', value: 5, unit: 'V', tolerance: { min: 4.75, max: 5.25 }, priority: 'must' },
  ],
  interfaces: [{ id: 'i-usbc', name: 'USB-C', kind: 'usb', params: {} }],
  structure: { boardMax: { w: 40, h: 30 }, connectorsOnEdge: true },
  process: { layers: 2, thicknessMm: 1.6, copperOz: 1, finish: 'HASL_LEAD_FREE', assembly: true },
  cost: { targetCny: 15, quantity: 100 },
  assumptions: [],
  openQuestions: [],
};

test('extractJson：容忍 markdown 代码块', () => {
  assert.equal(extractJson('```json\n{"a":1}\n```'), '{"a":1}');
});

test('extractJson：容忍前后废话', () => {
  assert.equal(extractJson('好的，这是结果：{"a":1} 希望有帮助'), '{"a":1}');
});

test('wisher：一次通过', async () => {
  const p = new FakeProvider([JSON.stringify(VALID_SPEC)]);
  const r = await wishToSpec(p, '做一个 USB-C 氛围灯');
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.attempts, 1);
  assert.equal(r.spec.metrics.length, 1);
});

test('wisher：模型带代码块也能解析', async () => {
  const p = new FakeProvider(['```json\n' + JSON.stringify(VALID_SPEC) + '\n```']);
  const r = await wishToSpec(p, '做一个灯');
  assert.equal(r.ok, true);
});

test('wisher：非 JSON 会重试，并把错误反馈给模型', async () => {
  const p = new FakeProvider(['这不是 JSON', JSON.stringify(VALID_SPEC)]);
  const r = await wishToSpec(p, '做一个灯');
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  // 第二次请求里应带上次的错误反馈
  const secondCall = p.calls[1]!;
  const userMsg = secondCall.find((m) => m.role === 'user')!;
  assert.match(userMsg.content, /上一次输出没有通过校验/);
});

test('wisher：缺容差的指标会被拒绝并重试', async () => {
  const bad = structuredClone(VALID_SPEC);
  delete (bad.metrics[0] as { tolerance?: unknown }).tolerance;
  const p = new FakeProvider([JSON.stringify(bad), JSON.stringify(VALID_SPEC)]);
  const r = await wishToSpec(p, '做一个灯');
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.match(p.calls[1]!.find((m) => m.role === 'user')!.content, /SPEC_METRIC_INCOMPLETE/);
});

test('wisher：连续失败后返回明确失败，不假装成功', async () => {
  const p = new FakeProvider(['坏', '还是坏', '依然坏']);
  const r = await wishToSpec(p, '做一个灯', { maxAttempts: 3 });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.attempts, 3);
  assert.match(r.error, /仍未通过校验/);
  assert.ok(r.diagnostics.length > 0);
});

test('wisher：模型调用异常直接失败', async () => {
  const p: LlmProvider = {
    id: 'boom',
    async complete() {
      throw new Error('网络断了');
    },
  };
  const r = await wishToSpec(p, '做一个灯');
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /网络断了/);
});

// ---------------------------------------------------------------------------
// DeepSeek provider（用假 fetch，不真调 API）
// ---------------------------------------------------------------------------

test('DeepSeek：没有 key 时构造即报错，不静默', () => {
  const prev = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  assert.throws(() => new DeepSeekProvider(), /缺少 DeepSeek API key/);
  if (prev !== undefined) process.env.DEEPSEEK_API_KEY = prev;
});

test('DeepSeek：解析 tool_calls 并回填 tool 消息', async () => {
  let captured: { body?: string; headers?: Record<string, string> } = {};
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    captured = {
      body: String(init.body),
      headers: init.headers as Record<string, string>,
    };
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  { id: 'call_1', function: { name: 'wish_gen_schematic', arguments: '{"parts":["C8734"]}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const provider = new DeepSeekProvider({ apiKey: 'test-key', fetchImpl: fakeFetch });
  const tools: ToolSpec[] = [
    {
      name: 'wish_gen_schematic',
      title: '生成原理图',
      description: 'x',
      inputSchema: { type: 'object', properties: { parts: { type: 'array' } } },
      idempotent: true,
      implemented: true,
      handler: async () => ({ ok: true, data: null }),
    },
    {
      name: 'wish_change',
      title: '未实现',
      description: 'y',
      inputSchema: { type: 'object' },
      idempotent: false,
      implemented: false,
      handler: async () => ({ ok: true, data: null }),
    },
  ];

  const res = await provider.complete([{ role: 'user', content: '做一个灯' }], tools);

  assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0]!.name, 'wish_gen_schematic');
  assert.deepEqual(res.toolCalls[0]!.input, { parts: ['C8734'] });
  assert.equal(res.usage?.promptTokens, 100);

  // 未实现的工具不应暴露给模型
  const body = JSON.parse(captured.body!) as { tools: Array<{ function: { name: string } }> };
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0]!.function.name, 'wish_gen_schematic');
  assert.match(captured.headers?.Authorization ?? '', /^Bearer test-key$/);
});

test('DeepSeek：HTTP 错误带状态码与安全提示，隐藏响应片段', async () => {
  const fakeFetch = (async () =>
    ({ ok: false, status: 401, text: async () => 'invalid api key' }) as unknown as Response) as unknown as typeof fetch;
  const provider = new DeepSeekProvider({ apiKey: 'bad', fetchImpl: fakeFetch });
  await assert.rejects(() => provider.complete([{ role: 'user', content: 'x' }], []), e => /401.*authentication failed/.test(String(e)) && !String(e).includes('invalid api key'));
});

test('parseToolArguments：常见畸形输入和代码围栏都能还原', async () => {
  const { parseToolArguments } = await import('../src/agents/deepseek.ts');
  const good = JSON.stringify({ nets: [{ name: 'GND', pins: ['U1.1'] }] });
  const shapes: Array<[string, string]> = [
    ['正常', good],
    ['双重编码', JSON.stringify(good)],
    ['转义无外层引号', good.replace(/"/g, '\\"')],
    ['代码围栏和尾部说明', '```json\n' + good + '\n```\n请执行'],
    ['缺少最外层右花括号', good.slice(0, -1)],
  ];
  for (const [label, raw] of shapes) {
    const parsed = parseToolArguments(raw) as { nets?: unknown };
    assert.ok(parsed.nets, `${label} 应解析出 nets，实际：${JSON.stringify(parsed).slice(0, 80)}`);
  }
});

test('DeepSeek：坏 JSON 参数不崩，保留原文', async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { content: '', tool_calls: [{ id: 'c1', function: { name: 't', arguments: '{bad json' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        }),
    }) as unknown as Response) as unknown as typeof fetch;
  const provider = new DeepSeekProvider({ apiKey: 'k', fetchImpl: fakeFetch });
  const res = await provider.complete([{ role: 'user', content: 'x' }], []);
  const input = res.toolCalls[0]!.input as { __raw?: string };
  assert.equal(input.__raw, '{bad json', '应保留原文，不崩溃');
});
