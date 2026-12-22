import { randomUUID } from 'node:crypto';
import type { LlmMessage, LlmProvider, LlmResponse, ToolSpec } from '../agent/types.ts';

type TextAction = { tool: string; input: Record<string, unknown> } | { final: string };

function parseAction(content: string, names: Set<string>): TextAction | undefined {
  try {
    const raw: unknown = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const keys = Object.keys(raw);
    if (keys.length === 1 && 'final' in raw && typeof raw.final === 'string') return { final: raw.final };
    if (keys.length === 2 && 'tool' in raw && typeof raw.tool === 'string' && names.has(raw.tool) &&
        'input' in raw && raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)) {
      return { tool: raw.tool, input: raw.input as Record<string, unknown> };
    }
  } catch {
    return;
  }
}

/** Translate the same AgentLoop tool protocol for chat-only model endpoints. */
export function withTextTools(provider: LlmProvider): LlmProvider {
  return {
    id: provider.id + ':text-tools',
    async complete(messages: LlmMessage[], tools: ToolSpec[]): Promise<LlmResponse> {
      const available = tools.filter(tool => tool.implemented);

      const names = new Set(available.map(tool => tool.name));
      const history: LlmMessage[] = messages.map(message => {
        if (message.role === 'tool') return {
          role: 'user',
          content: JSON.stringify({ toolResult: message.name, callId: message.toolCallId, result: message.content }),
        };
        if (message.role === 'assistant' && message.toolCalls?.length) return {
          role: 'assistant',
          content: JSON.stringify({ actions: message.toolCalls, summary: message.content }),
        };
        return message;
      });
      if (available.length === 0) return provider.complete(history, []);
      const instruction: LlmMessage = {
        role: 'system',
        content: '输出且只输出一个 JSON 对象。需要调用工具时返回 {"tool":"工具名","input":{}}。' +
          '可以结束任务时返回 {"final":"总结"}。每轮只调用一个工具。跟进工具回读结果。工具如下：' +
          JSON.stringify(available.map(tool => ({ name: tool.name, description: tool.description, input: tool.inputSchema }))),
      };
      const first = history[0];
      const request: LlmMessage[] = first?.role === 'system'
        ? [{ role: 'system', content: first.content + '\n\n' + instruction.content }, ...history.slice(1)]
        : [instruction, ...history];
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await provider.complete(request, []);
        const action = response.finishReason === 'stop' && !response.toolCalls.length
          ? parseAction(response.content, names) : undefined;
        if (action && 'final' in action) {
          return { ...response, content: action.final, toolCalls: [], finishReason: 'stop' };
        }
        if (action) {
          return { ...response, content: '', finishReason: 'tool_calls',
            toolCalls: [{ id: randomUUID(), name: action.tool, input: action.input }] };
        }
        request.push(
          { role: 'assistant', content: response.content },
          { role: 'user', content: '上一次返回格式不符合约定。请返回单个 JSON 对象，工具名必须来自清单。' },
        );
      }
      throw new Error('模型未返回有效的工具调用或结束结果');
    },
  };
}
