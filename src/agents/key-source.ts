/**
 * 本机模型凭据解析。
 *
 * 优先用显式环境变量；没有则从本机 DSH 凭据库里找可用的 OpenAI 兼容 key。
 * **只读不写，不打印密钥内容**——所有日志只输出来源名称。
 *
 * 支持的来源（按优先级）：
 *  1. DEEPSEEK_API_KEY                      → api.deepseek.com
 *  2. WISH_OPENAI_KEY + WISH_OPENAI_BASE_URL + WISH_MODEL（任意兼容端点）
 *  3. 本机 ~/.dsh/.credentials.yaml 的 refs 里可映射的 key（如通义千问兼容模式）
 */

import { compatibleEndpoint, profileEnvironment } from './model-profiles.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekProvider } from './deepseek.ts';
import { withTextTools } from './text-tool-provider.ts';
import type { LlmProvider } from '../agent/types.ts';

export type ProviderResolution = {
  toolMode: 'native' | 'text';
  provider: LlmProvider;
  /** 来源描述，用于日志（不含密钥） */
  source: string;
  model: string;
  baseUrl: string;
};

/** 续验只记录端点摘要，不写入地址中的私有路径或查询参数。 */
export function acceptanceModelId({ provider, baseUrl }: ProviderResolution): string {
  const endpoint = createHash('sha256').update(baseUrl.trim().replace(/\/$/, '')).digest('hex');
  return provider.id + '@' + endpoint;
}

/** 本机可用的 OpenAI 兼容预设 */
export const PRESETS: Record<string, { baseUrl: string; model: string; label: string }> = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', label: 'DeepSeek' },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    label: '通义千问（兼容模式）',
  },
};

const CRED_PATH = join(homedir(), '.dsh', '.credentials.yaml');

/** 从本机凭据库读 refs（只提取形如 KEY_NAME: sk-xxx 的行） */
export function loadLocalRefs(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(CRED_PATH)) return out;
  try {
    const text = readFileSync(CRED_PATH, 'utf-8');
    for (const m of text.matchAll(/^\s{2}([A-Z][A-Z0-9_]*):\s*(sk-\S+)\s*$/gm)) {
      out[m[1]!] = m[2]!;
    }
  } catch {
    // 读不到就当没有
  }
  return out;
}


/**
 * 解析一个可用的 provider。
 * 找不到就抛出**可操作**的错误（告诉用户三种配置方式），不静默降级。
 */
export function resolveProvider(
  env: NodeJS.ProcessEnv = process.env,
  getLocalRefs: () => Record<string, string> = loadLocalRefs,
  fetchImpl?: typeof fetch,
): ProviderResolution {
  const profile = env.WISH_PROVIDER?.trim().startsWith('profile:') ? env.WISH_PROVIDER.trim() : undefined;
  env = profileEnvironment(env);
  const toolMode = env.WISH_TOOL_MODE?.trim().toLowerCase() || 'native';
  if (toolMode !== 'native' && toolMode !== 'text') throw new Error('WISH_TOOL_MODE 只接受 native 或 text');
  const makeProvider = (providerName: 'deepseek' | 'qwen' | 'compatible', apiKey: string, baseUrl: string, model: string): LlmProvider => {
    const provider = new DeepSeekProvider({ providerName, apiKey, baseUrl, model, fetchImpl });
    return toolMode === 'text' ? withTextTools(provider) : provider;
  };
  const selected = env.WISH_PROVIDER?.trim().toLowerCase() || 'auto';
  if (!['auto', 'deepseek', 'compatible', 'qwen'].includes(selected)) {
    throw new Error('WISH_PROVIDER 只接受 auto、deepseek、compatible、qwen 或 profile:<id>');
  }
  // 1. 显式 DeepSeek
  const dk = env.DEEPSEEK_API_KEY;
  if ((selected === 'deepseek' || selected === 'auto') && dk?.trim()) {
    const p = PRESETS.deepseek!;
    return {
      toolMode,
      provider: makeProvider('deepseek', dk.trim(), p.baseUrl, env.DEEPSEEK_MODEL ?? p.model),
      source: profile ?? `env DEEPSEEK_API_KEY`,
      model: env.DEEPSEEK_MODEL ?? p.model,
      baseUrl: p.baseUrl,
    };
  }

  if (selected === 'deepseek') throw new Error('WISH_PROVIDER=deepseek 需要 DEEPSEEK_API_KEY');

  // 2. 任意 OpenAI 兼容端点
  const gk = env.WISH_OPENAI_KEY;
  const gb = env.WISH_OPENAI_BASE_URL;
  if ((selected === 'compatible' || selected === 'auto') && gk?.trim() && gb?.trim()) {
    const model = env.WISH_MODEL?.trim();
    if (!model) throw new Error('兼容端点需要 WISH_MODEL');
    const endpoint = compatibleEndpoint(gb.trim());
    return {
      toolMode,
      provider: makeProvider('compatible', gk.trim(), endpoint, model),
      source: profile ?? `env WISH_OPENAI_KEY`,
      model,
      baseUrl: endpoint,
    };
  }

  if (selected === 'compatible') {
    throw new Error('WISH_PROVIDER=compatible 需要 WISH_OPENAI_KEY 和 WISH_OPENAI_BASE_URL');
  }

  // 3. 通义千问的环境变量或本机凭据
  const qwen = env.QWEN_TOKEN_PLAN_CN_API_KEY?.trim() || getLocalRefs().QWEN_TOKEN_PLAN_CN_API_KEY;
  if (qwen) {
    const p = PRESETS.qwen!;
    return {
      toolMode,
      provider: makeProvider('qwen', qwen, p.baseUrl, env.WISH_MODEL ?? p.model),
      source: profile ?? `本机凭据 QWEN_TOKEN_PLAN_CN_API_KEY`,
      model: env.WISH_MODEL ?? p.model,
      baseUrl: p.baseUrl,
    };
  }

  if (selected === 'qwen') throw new Error('WISH_PROVIDER=qwen 需要 QWEN_TOKEN_PLAN_CN_API_KEY');

  throw new Error(
    '找不到可用的模型凭据。三种方式任选：\n' +
      '  1) export DEEPSEEK_API_KEY=sk-...\n' +
      '  2) export WISH_OPENAI_KEY=sk-... && export WISH_OPENAI_BASE_URL=https://…/v1 && export WISH_MODEL=…\n' +
      '  3) 在本机 ~/.dsh/.credentials.yaml 的 refs 里配置 QWEN_TOKEN_PLAN_CN_API_KEY',
  );
}

/** 有可用 provider 则返回，否则 null（供不需要模型的路径判断） */
export function tryResolveProvider(): ProviderResolution | null {
  try {
    return resolveProvider();
  } catch {
    return null;
  }
}

export { CRED_PATH };
