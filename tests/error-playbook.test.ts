import assert from 'node:assert/strict';
import test from 'node:test';
import { playbookFor, renderPlaybook, knownErrorCodes } from '../src/agent/error-playbook.ts';

test('修法库：不可重试的错误明确标注', () => {
  // LOCK_VIOLATION / SPEC_REQUIRED 这类重试毫无意义，必须标 retryable:false
  for (const code of ['LOCK_VIOLATION', 'SPEC_REQUIRED', 'NEW_PART_NOT_FOUND', 'DEVICE_NO_PINS']) {
    const pb = playbookFor(code);
    assert.ok(pb, `${code} 应有修法`);
    assert.equal(pb!.retryable, false, `${code} 不应声称可原样重试`);
  }
});

test('修法库：连线破坏网络时给出正确出路', () => {
  const pb = playbookFor('WIRING_WOULD_BREAK_NET');
  assert.ok(pb);
  assert.equal(pb!.retryable, true, '改用完整成员后可以重试');
  // 必须明确禁止「只连一个引脚硬压」
  assert.match(String(pb!.wrongMove), /不要|禁止/);
  // 必须指向 eda_replace（换器件的正解）
  assert.ok(
    pb!.steps.some((s) => s.includes('eda_replace')),
    '应告诉它换器件用 eda_replace',
  );
});

test('修法库：换料失败时禁止静默换料', () => {
  const pb = playbookFor('NEW_PART_NOT_FOUND');
  assert.ok(pb);
  assert.match(String(pb!.wrongMove), /不要换|等于没改/);
});

test('修法库：渲染文本精简且含关键信息', () => {
  const txt = renderPlaybook('WIRING_WOULD_BREAK_NET');
  assert.ok(txt.length > 0);
  assert.ok(txt.length < 400, `不该超过 400 字，实际 ${txt.length}`);
  assert.match(txt, /禁止|不要/, '应含禁止项');
  assert.match(txt, /eda_replace/, '应含正解');
});

test('修法库：未知错误码返回空（不硬编造）', () => {
  assert.equal(playbookFor('SOME_UNKNOWN_CODE'), null);
  assert.equal(renderPlaybook('SOME_UNKNOWN_CODE'), '');
});

test('修法库：覆盖了关键的高频错误码', () => {
  const codes = knownErrorCodes();
  // 这些是实测中最常撞到的
  for (const must of [
    'NO_CONTEXT',
    'NOTHING_PLACED',
    'DUPLICATE_DESIGNATOR',
    'COMPONENT_NOT_FOUND',
    'WIRING_WOULD_BREAK_NET',
    'SCH_SINGLE_PIN_NET',
    'PCB_NO_OUTLINE',
    'LOCK_VIOLATION',
  ]) {
    assert.ok(codes.includes(must), `应覆盖 ${must}`);
  }
  assert.ok(codes.length >= 20, `已知码应不少于 20 个，实际 ${codes.length}`);
});
test('intent 持久化：session.save 后另一个 Session 实例能读回', async () => {
  const { Session } = await import('../src/agent/session.ts');
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');

  const dir = mkdtempSync(join(tmpdir(), 'wish-intent-'));
  const s1 = Session.openOrCreate(dir);
  s1.state.design = {
    ...(s1.state.design ?? {}),
    eda: {
      sessionId: 'x',
      intent: {
        nets: [{ name: 'VBUS_5V', pins: ['U1.1', 'C1.1'] }],
        unresolved: 0,
        declaredAt: new Date().toISOString(),
        unresolvedPins: [],
      },
    },
  };
  s1.save();

  // 新实例（模拟另一个进程）应能读回
  const s2 = Session.openOrCreate(dir);
  const intent = (s2.state.design as { eda?: { intent?: { nets: Array<{ name: string }> } } })?.eda?.intent;
  assert.ok(intent, 'intent 应被持久化');
  assert.equal(intent!.nets[0]!.name, 'VBUS_5V');
});
