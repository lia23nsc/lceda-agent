import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function compatibleEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
        !url.username && !url.password && !/[?#]/.test(raw)) {
      return url.href.replace(/\/+$/, '');
    }
  } catch { /* Never echo a URL that might include credentials. */ }
  throw new Error('端点须使用 HTTPS 或回环 HTTP，不能包含账号、查询或片段');
}

export function validModelName(model:unknown):model is string {
  return typeof model === 'string' && /^[a-zA-Z0-9_.:/@+-]{1,160}$/.test(model);
}

function parse(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模型配置须为对象');
  const row = raw as Record<string, unknown>;
  const { id, provider, model, mode = 'native', keyEnv, baseUrl } = row;
  if (Object.keys(row).some(k => !['id','provider','model','mode','keyEnv','baseUrl'].includes(k)) ||
      typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/.test(id) ||
      !validModelName(model) ||
      (mode !== 'text' && mode !== 'native') ||
      typeof provider !== 'string' || !['deepseek','qwen','openai','ollama','compatible'].includes(provider))
    throw new Error('模型配置字段不合法');
  if (provider === 'ollama' ? keyEnv !== undefined :
      typeof keyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(keyEnv))
    throw new Error('云端需指定 keyEnv，本机 Ollama 不接受密钥');
  if (provider === 'compatible' ? typeof baseUrl !== 'string' : baseUrl !== undefined)
    throw new Error('仅 compatible 必须指定 baseUrl');
  const endpoint = provider === 'openai' ? 'https://api.openai.com/v1'
    : provider === 'ollama' ? 'http://127.0.0.1:11434/v1'
    : typeof baseUrl === 'string' ? compatibleEndpoint(baseUrl) : undefined;
  return { id, provider, model, mode, keyEnv: typeof keyEnv === 'string' ? keyEnv : undefined, endpoint };
}

export function readProfiles(file: string) {
  if (!isAbsolute(file)) throw new Error('WISH_PROFILES_FILE 需要绝对路径');
  let rows: unknown;
  try { rows = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取模型配置 JSON'); }
  if (!Array.isArray(rows)) throw new Error('模型配置需要 JSON 数组');
  const profiles = rows.map(parse);
  if (new Set(profiles.map(p => p.id)).size !== profiles.length) throw new Error('模型配置 id 重复');
  return profiles;
}

// Expand only the chosen account. Do not mutate the caller or inherit another model.
export function profileEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const selected = env.WISH_PROVIDER?.trim();
  if (!selected?.startsWith('profile:')) return env;
  const p = readProfiles(env.WISH_PROFILES_FILE ?? '').find(row => row.id === selected.slice(8));
  if (!p) throw new Error('找不到指定的模型配置');
  const key = p.keyEnv ? env[p.keyEnv]?.trim() : 'ollama';
  if (!key) throw new Error('所选模型配置缺少凭据');
  const common = { WISH_TOOL_MODE: p.mode, WISH_MODEL: p.model };
  if (p.provider === 'deepseek') return { ...common, WISH_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: key, DEEPSEEK_MODEL: p.model };
  if (p.provider === 'qwen') return { ...common, WISH_PROVIDER: 'qwen', QWEN_TOKEN_PLAN_CN_API_KEY: key };
  return { ...common, WISH_PROVIDER: 'compatible', WISH_OPENAI_KEY: key, WISH_OPENAI_BASE_URL: p.endpoint };
}
