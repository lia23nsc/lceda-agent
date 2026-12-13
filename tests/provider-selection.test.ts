import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProvider } from '../src/agents/key-source.ts';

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
