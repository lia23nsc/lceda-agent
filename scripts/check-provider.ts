import { resolveProvider } from '../src/agents/key-source.ts';
import type { LlmMessage, ToolSpec } from '../src/agent/types.ts';

let stage = '解析模型配置';
try {
  const { provider } = resolveProvider();
  const marker = crypto.randomUUID();
  const tool: ToolSpec = {
    name: 'read_fixture', title: '接口自检', description: '读取本轮随机标记',
    implemented: true, idempotent: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => ({ ok: true, data: { marker } }),
  };
  const history: LlmMessage[] = [
    { role: 'user', content: '请调用一次 read_fixture 获取标记，得到工具结果后只回复 marker 的原值。' },
  ];
  stage = '请求工具调用';
  const action = await provider.complete(history, [tool]);
  stage = '校验工具名称、调用 ID 和参数';
  const call = action.toolCalls[0];
  if (action.toolCalls.length !== 1 || call?.name !== tool.name || !call.id?.trim() ||
      JSON.stringify(call.input) !== '{}') throw new Error();
  history.push({ role: 'assistant', content: action.content, toolCalls: action.toolCalls },
    { role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify({ marker }) });
  stage = '关闭工具并回填结果';
  const result = await provider.complete(history, []);
  stage = '核对随机标记';
  if (result.toolCalls.length || result.content.trim() !== marker) throw new Error();
  console.log(provider.id, '工具调用和结果回填通过');
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const detail = stage === '解析模型配置' ? message : message.match(/HTTP \d{3}/)?.[0] ?? '';
  console.error(stage + '失败', detail);
  process.exitCode = 1;
}
