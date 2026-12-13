import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptanceModelId, resolveProvider } from '../src/agents/key-source.ts';

const env = {
  DEEPSEEK_API_KEY: 'fake-deepseek-key',
  WISH_OPENAI_KEY: 'fake-compatible-key',
  WISH_OPENAI_BASE_URL: 'http://localhost:1234/v1',
  WISH_MODEL: 'test-model',
};
test('显式选兼容端点时跳过同时存在的 DeepSeek 配置', () => {
  const result = resolveProvider({ ...env, WISH_PROVIDER: 'compatible' }, () => ({}));
  assert.equal(result.baseUrl, env.WISH_OPENAI_BASE_URL);
  assert.equal(result.model, 'test-model');
});
test('保留默认顺序，显式指定的端点缺凭据时返回错误', () => {
  assert.match(resolveProvider(env, () => ({})).source, /DEEPSEEK_API_KEY/);
  assert.throws(() => resolveProvider({ WISH_PROVIDER: 'deepseek' }, () => ({})), /DEEPSEEK_API_KEY/);
  assert.throws(() => resolveProvider({ WISH_PROVIDER: 'unrecognized' }, () => ({})), /WISH_PROVIDER/);
});

test('同名模型的服务来源与工具模式可区分', () => {
  const config = { ...env, QWEN_TOKEN_PLAN_CN_API_KEY: 'fake-qwen', DEEPSEEK_MODEL: env.WISH_MODEL };
  for (const name of ['qwen', 'compatible', 'deepseek']) {
    for (const mode of ['native', 'text']) {
      const { provider } = resolveProvider({ ...config, WISH_PROVIDER: name, WISH_TOOL_MODE: mode });
      assert.equal(provider.id, name + ':test-model' + (mode === 'text' ? ':text-tools' : ''));
    }
  }
});

test('制造续验区分端点与工具模式，不记录明文端点或凭据', () => {
  const id = (extra = {}) => acceptanceModelId(resolveProvider({
    ...env, WISH_PROVIDER: 'compatible', ...extra,
  }));
  assert.equal(id(), id({ WISH_OPENAI_BASE_URL: env.WISH_OPENAI_BASE_URL + '/' }));
  assert.equal(id(), id({ WISH_OPENAI_KEY: 'new-key' }));
  assert.notEqual(id(), id({ WISH_OPENAI_BASE_URL: 'http://localhost:4567/v1' }));
  assert.notEqual(id(), id({ WISH_TOOL_MODE: 'text' }));
  assert.doesNotMatch(id(), /localhost|fake-compatible-key/);
});
