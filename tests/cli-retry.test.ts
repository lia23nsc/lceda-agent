import assert from 'node:assert/strict';
import test from 'node:test';
import { isTransient, describeFailure } from '../src/lceda/cli.ts';

/**
 * 重试与错误信息的**纯函数**测试。
 *
 * 为什么不测真实进程：Windows 上 .sh 不能直接执行（execFile 报 EFTYPE），
 * 造一个跨平台的假 CLI 反而比被测逻辑更复杂。这里直接测判定逻辑。
 */

test('瞬时故障：超时 / 被杀 / 管道断 → 值得重试', () => {
  assert.equal(isTransient({ killed: true }), true, '超时被杀');
  assert.equal(isTransient({ signal: 'SIGTERM' }), true, '收到信号');
  assert.equal(isTransient({ code: 'ETIMEDOUT' }), true);
  assert.equal(isTransient({ code: 'ECONNRESET' }), true);
  assert.equal(isTransient({ code: 'EPIPE' }), true);
  assert.equal(isTransient({ message: 'Command failed: ... timed out after 120000ms' }), true);
  assert.equal(isTransient({ message: 'operation timeout' }), true);
});

test('业务错误：不重试（重试也不会变对）', () => {
  assert.equal(isTransient({ code: 'ENOENT' }), false, '找不到文件不是瞬时故障');
  assert.equal(isTransient({ message: '位号 U1 已存在，不能重复放置' }), false);
  assert.equal(isTransient({ message: '参数校验失败' }), false);
  assert.equal(isTransient({}), false);
});

test('错误信息：带退出码和 stderr，够诊断', () => {
  const msg = describeFailure({
    code: 2,
    stderr: 'boom: something broke',
    stdout: '',
    message: 'Command failed: xxx',
  });
  assert.match(msg, /exit=2/);
  assert.match(msg, /boom: something broke/);
});

test('错误信息：stderr 为空时退回 message', () => {
  const msg = describeFailure({ message: 'Command failed: 没有更多信息' });
  assert.match(msg, /没有更多信息/);
});

test('错误信息：同时有 stdout 和 stderr 时都给出来', () => {
  const msg = describeFailure({
    code: 1,
    stdout: 'partial output',
    stderr: 'real error',
  });
  assert.match(msg, /stderr=real error/);
  assert.match(msg, /stdout=partial output/);
});

test('错误信息：超长内容被截断（避免把上下文撑爆）', () => {
  const huge = 'x'.repeat(2000);
  const msg = describeFailure({ code: 1, stderr: huge });
  assert.ok(msg.length < 700, `应截断，实际 ${msg.length} 字符`);
});

test('错误信息：空对象也有兜底文本', () => {
  const msg = describeFailure({});
  assert.ok(msg.length > 0);
  assert.match(msg, /未知原因/);
});
test('错误信息：超时要说清是「超时」而不是 exit=null', () => {
  const msg = describeFailure({ killed: true, message: 'Command failed' });
  assert.match(msg, /超时/, '应明说超时');
  assert.match(msg, /卡住|没就绪/, '应给出可能原因');
});

test('错误信息：找不到 CLI 要指出来', () => {
  const msg = describeFailure({ code: 'ENOENT', message: 'spawn x ENOENT' });
  assert.match(msg, /找不到 CLI/);
});
