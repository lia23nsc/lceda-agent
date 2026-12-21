import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extract, validateDraft, prepareInput, replayInput, verifyProfile } from '../src/agents/typec-input.ts';

for (const mode of ['native','text']) {
  test(mode+' 纠正、HTTP 和 Token 计量及需求回放',async t=>{
    const dir = mkdtempSync(join(tmpdir(),'p4-'));
    const env = process.env;
    t.after(()=>{process.env=env; rmSync(dir,{recursive:true,force:true});});
    process.env={...env,WISH_PROVIDER:'compatible',WISH_MODEL:'test',WISH_OPENAI_KEY:'test-only',
      WISH_OPENAI_BASE_URL:'https://example.invalid',WISH_TOOL_MODE:mode};
    let calls=0;
    t.mock.method(globalThis,'fetch',async (_url:unknown, init:RequestInit)=>{
      assert.doesNotMatch(String(init.body),/C[0-9]{5,}|test-only/);
      const content = ++calls===1 ? '{' : JSON.stringify(draft);
      return Response.json({choices:[{message:{content},finish_reason:'stop'}],
        usage:{prompt_tokens:13,completion_tokens:7}});
    });
    const spec=await prepareInput(dir,goal,'task');
    assert.deepEqual(replayInput(dir,'task'),spec);
    assert.throws(()=>replayInput(dir,'wrong'));
    const report = readFileSync(join(dir,'requirements.json'),'utf8');
    assert.doesNotMatch(report,/test-only|example.invalid/);
    const data = JSON.parse(report);
    verifyProfile(data,data.model,mode,goal);
    for (const patch of [{mode:'wrong'},{model:'other'},{goal:'wrong'},{stats:{...data.stats,http:3}}])
      assert.throws(()=>verifyProfile({...data,...patch},data.model,mode,goal));
    assert.deepEqual(JSON.parse(report).stats,{calls:2,http:2,promptTokens:26,completionTokens:14,
      usageReports:2,failures:['INVALID_JSON']});
  });
}

const goal = '设计 USB-C 5V 取电板，2P 排针输出，无需数据和 PD，优先紧凑';
const draft = {task:'usb_c_power_sink', voltageMv:5000, output:'header_2p', dataTransfer:false,
  powerDelivery:false, preferences:['compact']};

test('只允许原文支持的需求，不预置器件', () => {
  const spec = validateDraft(goal,draft);
  assert.deepEqual(spec.lockedParts,{});
  assert.equal(spec.voltageMv.source,'user');
  assert.equal(spec.currentMa.source,'unknown');
});
for (const extra of ['，9V','，还需降压','，支持 PD','，C12345','，1A','，必须铺铜']) {
  test('拒绝未覆盖条件 '+extra,()=>assert.throws(()=>validateDraft(goal+extra,draft)));
}
test('缺参、模型增补或伪造锁定均拒绝',()=>{
  assert.throws(()=>validateDraft(goal.replace('5V',''),draft),/CONFIRM/);
  for(const patch of [{lockedParts:{usb:'C123'}},{force:true},{voltageMv:9000},{preferences:[]}])
    assert.throws(()=>validateDraft(goal,{...draft,...patch}));
});
test('非法 JSON 最多两次，模型没有工具',async()=>{
  let calls=0;
  await assert.rejects(extract(goal,{id:'fake',async complete(_,tools){
    assert.deepEqual(tools,[]);
    calls++;
    return {content:'{',toolCalls:[],finishReason:'stop'};
  }}));
  assert.equal(calls,2);
});
