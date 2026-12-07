/**
 * capabilities 自描述清单（学自 akcli 的 capabilities 命令，MIT，只取思路）。
 *
 * 作用：任何外部 agent 客户端（MCP host、脚本、另一个 AI）拿到这份 JSON，
 * 就能知道：有哪些工具、每个工具的参数 schema、当前环境缺什么。
 * 不需要读我们的源码。
 */

import { locateCli } from '../lceda/cli.ts';
import { createRegistry } from '../tools/index.ts';
import { tryResolveProvider } from '../agents/key-source.ts';

export type CapabilityReport = {
  name: string;
  version: string;
  tools: Array<{
    name: string;
    title: string;
    implemented: boolean;
    idempotent: boolean;
    description: string;
    inputSchema: unknown;
  }>;
  environment: {
    lcedaCli: { available: boolean; path?: string; note?: string };
    llm: { available: boolean; source?: string; model?: string };
  };
  /** 给客户端的调用要点（踩坑浓缩） */
  callingNotes: string[];
};

export function buildCapabilities(): CapabilityReport {
  const registry = createRegistry();
  const cli = locateCli();
  const llm = tryResolveProvider();

  return {
    name: 'wish',
    version: '0.1.0',
    tools: registry.list().map((t) => ({
      name: t.name,
      title: t.title,
      implemented: t.implemented,
      idempotent: t.idempotent,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    environment: {
      lcedaCli: {
        ...(cli.found
          ? { available: true, path: cli.path }
          : { available: false, note: cli.error ?? '未找到；装嘉立创EDA专业版桌面客户端 ≥4.1.126' }),
      },
      llm: {
        ...(llm
          ? { available: true, source: llm.source, model: llm.model }
          : { available: false, note: '设置 DEEPSEEK_API_KEY 或 WISH_OPENAI_*，或依赖本机凭据' }),
      },
    },
    callingNotes: [
      'eda_wiring 的 nets 参数接受数组或 {nets:[...]}；畸形 JSON 会被 coerceNets 宽松解析',
      'eda_place 的坐标有自动避让，返回 adjustedFrom 说明被移动过',
      'eda_check 只报告本次会话放置的器件；历史残留会被忽略',
      'eda_project 传 {fresh:true} 才会新建干净图页',
      'eda_inspect 默认摘要模式；{full:true} 才返回全量',
    ],
  };
}
