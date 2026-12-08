import assert from 'node:assert/strict';
import test from 'node:test';
import { toolFailure } from '../src/tools/tool-error.ts';
import { CliError } from '../src/lceda/cli.ts';

/**
 * 工具层错误包装：**底层码要能透上来**。
 *
 * 实测问题：以前所有工具都写 `code: 'EDA_XXX_FAILED'`，
 * 把「超时 / 找不到 CLI / 输出格式不对」全压平成同一个码，
 * Agent 永远只看到 `EDA_PLACE_FAILED` + 一段模糊命令文本，只能瞎试。
 */

test('CLI 超时要透出 CLI_TIMEOUT，不能被压成工具级码', () => {
  const r = toolFailure(new CliError('CLI_TIMEOUT', '超时了'), 'EDA_PLACE_FAILED');
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'CLI_TIMEOUT', '应保留底层码');
  assert.match(String(r.error?.fixHint), /编辑器|握手/, '应给可操作的修法');
});

test('找不到 CLI 要透出 CLI_NO_BINARY，且说明重试没用', () => {
  const r = toolFailure(new CliError('CLI_NO_BINARY', 'ENOENT'), 'EDA_PROJECT_FAILED');
  assert.equal(r.error?.code, 'CLI_NO_BINARY');
  assert.match(String(r.error?.fixHint), /重试没用|LCEDA_CLI/);
});

test('CLI 输出格式不对要透出 CLI_BAD_OUTPUT', () => {
  const r = toolFailure(new CliError('CLI_BAD_OUTPUT', '不是 JSON'), 'EDA_INSPECT_FAILED');
  assert.equal(r.error?.code, 'CLI_BAD_OUTPUT');
  assert.match(String(r.error?.fixHint), /版本/);
});

test('普通业务错误保持工具级码（不硬造底层码）', () => {
  const r = toolFailure(new Error('位号 U1 已存在'), 'EDA_PLACE_FAILED');
  assert.equal(r.error?.code, 'EDA_PLACE_FAILED');
  assert.equal(r.error?.message, '位号 U1 已存在');
});

test('显式 fixHint 优先于默认提示', () => {
  const r = toolFailure(new CliError('CLI_TIMEOUT', 'x'), 'EDA_PLACE_FAILED', {
    fixHint: '自定义修法',
  });
  assert.equal(r.error?.fixHint, '自定义修法');
});

test('未知异常也能兜住', () => {
  const r = toolFailure('一个字符串', 'SOMETHING_FAILED');
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'SOMETHING_FAILED');
  assert.ok(String(r.error?.message).length > 0);
});