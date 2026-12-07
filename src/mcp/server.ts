/**
 * MCP Server（stdio，零依赖，手写 JSON-RPC 2.0）。
 *
 * 这是"像 Codex / DSH 一样"的接入点：任何支持 MCP 的宿主接上它，
 * 立刻获得 12 个硬件设计工具。
 *
 * 传输：换行分隔的 JSON-RPC（MCP stdio 约定）。
 * 方法：initialize / tools/list / tools/call / ping / shutdown。
 */

import { createInterface } from 'node:readline';
import { Session } from '../agent/session.ts';
import { createRegistry } from '../tools/index.ts';
import type { ToolSpec } from '../agent/types.ts';

type RpcRequest = {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
};

type RpcResponse = {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type McpServerOptions = {
  /** 工程目录；不存在则创建 */
  projectDir: string;
  /** 日志输出（默认 stderr，避免污染 stdout 协议流） */
  log?: (m: string) => void;
};

export class McpServer {
  private readonly registry = createRegistry();
  private readonly session: Session;
  private readonly log: (m: string) => void;

  constructor(opts: McpServerOptions) {
    this.session = Session.openOrCreate(opts.projectDir);
    this.log = opts.log ?? ((m) => process.stderr.write(`[wish-mcp] ${m}\n`));
  }

  /** 处理一条请求，返回响应（不写 stdout，便于测试） */
  async handle(req: RpcRequest): Promise<RpcResponse | null> {
    const id = req.id ?? null;

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'wish', version: '0.1.0' },
        },
      };
    }

    if (req.method === 'notifications/initialized') return null;

    if (req.method === 'ping') return { jsonrpc: '2.0', id, result: {} };

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: this.registry.describe().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };
    }

    if (req.method === 'tools/call') {
      const params = (req.params ?? {}) as { name?: string; arguments?: unknown };
      if (!params.name) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: '缺少 params.name' } };
      }
      const result = await this.registry.call(params.name, params.arguments ?? {}, this.session.context());
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: !result.ok,
        },
      };
    }

    if (req.method === 'shutdown') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `未知方法：${req.method}` } };
  }

  /** 启动 stdio 循环 */
  serve(): void {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    /**
     * 串行化：MCP 协议本身允许乱序响应（靠 id 匹配），但工具调用会改工程状态，
     * 并发执行会出现「先 export 后 gen」这类竞态。这里用一条 Promise 链强制顺序。
     */
    let queue: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req: RpcRequest;
      try {
        req = JSON.parse(trimmed) as RpcRequest;
      } catch {
        this.write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
        return;
      }
      queue = queue.then(async () => {
        try {
          const res = await this.handle(req);
          if (res) this.write(res);
          if (req.method === 'shutdown') process.exit(0);
        } catch (err) {
          this.write({
            jsonrpc: '2.0',
            id: req.id ?? null,
            error: { code: -32603, message: (err as Error).message },
          });
        }
      });
    });
    this.log('ready（stdio）');
  }

  private write(res: RpcResponse): void {
    process.stdout.write(JSON.stringify(res) + '\n');
  }

  /** 供调试：打印工具清单 */
  listTools(): Array<Pick<ToolSpec, 'name' | 'title' | 'implemented'>> {
    return this.registry.list().map((t) => ({ name: t.name, title: t.title, implemented: t.implemented }));
  }
}
