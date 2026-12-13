import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEdaAgent } from '../src/agents/eda-agent.ts';
import { Session } from '../src/agent/session.ts';
import type { LlmProvider } from '../src/agent/types.ts';

test('模型提前结束或尝试强制导出都无法通过制造验收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-delivery-'));
  try {
    const session = Session.create(dir);
    let turn = 0;
    const provider: LlmProvider = {
      id: 'fixture',
      async complete() {
        if (turn++ === 0) return {
          content: '',
          toolCalls: [{ id: '1', name: 'eda_fab', input: { force: true } }],
          finishReason: 'tool_calls',
        };
        return { content: '已成功交付', toolCalls: [], finishReason: 'stop' };
      },
    };
    const result = await runEdaAgent(provider, session, '设计一块板并导出制造文件', { requireVerifiedFab: true });
    assert.equal(result.ok, false);
    assert.equal(result.failedAt, 'verification');
    const attempt = result.steps[0]?.result;
    assert.ok(attempt && !attempt.ok);
    assert.equal(attempt.error.code, 'TOOL_CALL_NOT_ALLOWED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('明确的设计缺口在 PCB 同步前反馈给模型，并允许修复后重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wish-preflight-'));
  try {
    const session = Session.create(dir);
    let turn = 0;
    const provider: LlmProvider = {
      id: 'fixture',
      async complete() {
        return turn++ < 2 ? {
          content: '',
          toolCalls: [{ id: String(turn), name: 'eda_pcb_sync', input: {} }],
          finishReason: 'tool_calls',
        } : { content: '需要补齐器件', toolCalls: [], finishReason: 'stop' };
      },
    };
    const result = await runEdaAgent(provider, session, 'Type-C 验收', {
      requireVerifiedFab: true,
      validateDesign: () => '需要确认 CC 电阻阻值',
    });
    assert.equal(result.ok, false);
    assert.equal(result.steps.length, 2);
    for (const { result: step } of result.steps) {
      assert.ok(!step.ok);
      assert.equal(step.error.code, 'DESIGN_REQUIREMENT_UNMET');
      assert.equal(step.error.message, '需要确认 CC 电阻阻值');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
