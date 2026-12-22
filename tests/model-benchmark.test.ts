import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkModel } from '../scripts/benchmark-model.ts';
import { modelSession } from '../src/agents/model-session.ts';
import type { ToolSpec } from '../src/agent/types.ts';

const env = { WISH_PROVIDER:'compatible', WISH_MODEL:'fixture', WISH_OPENAI_KEY:'fixture-key',
  WISH_OPENAI_BASE_URL:'https://example.invalid/private' };
const plan = { title:'直通板', modules:['电源直通'], questions:[], parts:['J1','J2'].map(ref =>
  ({ ref, query:'HDR-M-2.54_1x2', purpose:'直插排针' })) };
const pending = { title:'电源转换', modules:[], parts:[], questions:['输入和输出电压是多少？最大电流？'] };
function reply(content:unknown, finish = 'stop', usage:unknown = {prompt_tokens:13,completion_tokens:7}) {
  return Response.json({ choices:[{finish_reason:finish, message:{content:typeof content === 'string' ? content : JSON.stringify(content)}}], usage });
}
const tool: ToolSpec = { name:'fixture', title:'test', description:'test', inputSchema:{type:'object'},
  implemented:true, idempotent:true, async handler(){ throw Error('工具不应执行'); } };

test('基准只接受显式配置，自动选择前停止', async () => {
  for (const WISH_PROVIDER of ['', 'auto', ' AUTO ']) {
    await assert.rejects(benchmarkModel({...env,WISH_PROVIDER}, async () => { throw Error('不应请求'); }), /WISH_PROVIDER/);
  }
});

test('同一规划任务，宿主澄清零请求，模型首次和纠正成功分开统计', async () => {
  for (const mode of ['text','native']) {
    const config = {...env, WISH_TOOL_MODE:mode};
    const requests:Record<string,unknown>[] = [];
    const report = await benchmarkModel(config, async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      config.WISH_MODEL = 'changed';
      return reply(requests.length===1 ? '{' : requests.length===2 ? plan : pending);
    });
    assert.ok(report.ok);
    assert.equal(report.mode, mode);
    assert.equal(report.source, 'injected');
    assert.deepEqual(report.cases.map(c=>[c.id,c.calls,c.ok]), [['mapping',0,true],['headers',2,true],['regulator',1,true]]);
    assert.deepEqual([report.firstPass,report.finalPass,report.modelCases], [1,2,2]);
    assert.deepEqual([report.calls,report.http,report.usageReports,report.promptTokens,report.completionTokens], [3,3,3,39,21]);
    assert.ok(requests.every(r => r.model === 'fixture' && !r.tools));
    assert.doesNotMatch(JSON.stringify(report), /example.invalid|private|fixture-key|HDR-M|直通板/);
  }
});

test('文本协议内部补正按两次实际请求计量，限额检查在发送前', async () => {
  for (const http of [1,2]) {
    let n = 0;
    const session = modelSession({...env,WISH_TOOL_MODE:'text'}, {calls:1,http}, async () =>
      reply(++n===1 ? 'bad' : {tool:'fixture',input:{}}));
    const result = session.provider.complete([], [tool]);
    if (http === 1) await assert.rejects(result, /HTTP_BUDGET/);
    else assert.equal((await result).toolCalls[0]?.name,'fixture');
    await assert.rejects(session.provider.complete([], [tool]), /CALL_BUDGET/);
    const r = session.report();
    assert.deepEqual([r.calls, r.http, n, r.promptTokens, r.completionTokens], [1,http,http,13*http,7*http]);
  }
});

test('规划模型夹带工具和多余字段均需纠正，两道题共享明确的请求上限', async () => {
  for (const WISH_TOOL_MODE of ['native','text']) {
    const replies = [
      Response.json({choices:[{finish_reason:'tool_calls', message:{content:JSON.stringify(plan),
        tool_calls:[{id:'fake',function:{name:'fixture',arguments:'{}'}}]}}]}),
      reply(plan),reply({...pending,action:'unexpected'}),reply(pending),
    ];
    const report = await benchmarkModel({...env,WISH_TOOL_MODE}, async()=>replies.shift()!);
    assert.ok(report.ok);
    assert.deepEqual([report.calls,report.http,report.firstPass,report.finalPass],[4,4,0,2]);
    assert.deepEqual(report.cases.map(c=>c.lastIssue),[undefined,'UNEXPECTED_TOOL','INVALID_DRAFT']);
    assert.equal(report.usageReports,3);
    assert.equal(report.promptTokens,null);
  }
});

test('接口限流、超时、拒答、异常响应均停止，禁止把凭据或原文放进报告', async () => {
  for (const [code, transport] of [
    ['HTTP_429', async () => new Response('reflected fixture-key', {status:429})],
    ['TIMEOUT', async () => { throw new DOMException('fixture-key', 'AbortError'); }],
    ['REFUSED', async () => Response.json({choices:[{finish_reason:'stop', message:{content:JSON.stringify(plan),refusal:'fixture-key'}}]})],
    ['REFUSED', async () => reply(plan,'content_filter')],
    ['INVALID_RESPONSE', async () => new Response('private response')],
    ['TRANSPORT', async () => {throw Error('fixture-key');}],
  ] as const) {
    const result = await benchmarkModel(env,transport);
    assert.equal(result.ok,false);
    assert.equal(result.http,1);
    assert.equal(result.cases.at(-1)?.failure,code);
    assert.doesNotMatch(JSON.stringify(result),/fixture-key|private|example.invalid/);
  }
});

test('精确需求不能用错误规格、转澄清或截断草案冒充通过，未知用量不报零', async () => {
  const wrong = ['HDR 4P', '排母 2.54 mm 1x2', '12.54 mm 2P 排针', '2x2P 排针 2.54 mm', '排针 2.54 mm 2P 弯针'].map(query =>
    ({...plan, parts:plan.parts.map(p=>({...p,query}))}));
  for (const value of [...wrong,pending,'{',plan]) {
    const r = await benchmarkModel(env, async () => reply(value, value===plan?'length':'stop', {prompt_tokens:4}));
    assert.equal(r.ok,false);
    assert.equal(r.cases.find(c=>c.id==='headers')?.ok,false);
    assert.equal(r.promptTokens,null);
    assert.equal(r.completionTokens,null);
    if (value==='{' || value===plan) {
      assert.equal(r.http,2);
      assert.equal(r.cases.at(-1)?.failure,'CORRECTIONS_EXHAUSTED');
      assert.equal(r.cases.at(-1)?.lastIssue,value===plan?'TRUNCATED':'INVALID_JSON');
    }
  }
});

test('异常模型名不会暴露额外地址、环境内容或错误信息', async () => {
  let calls = 0;
  await assert.rejects(benchmarkModel({...env, WISH_MODEL:'invalid\nfixture-key'}, async () => {
    calls++;
    return reply(plan);
  }), error => !String(error).includes('fixture-key'));
  assert.equal(calls,0);
});

test('按供应商报告的 Token 累计，越限或缺报后不再调用模型', async () => {
  for (const tokens of [-1,0.5,NaN]) assert.throws(()=>modelSession(env,{calls:2,http:3,tokens}), /budget/);
  for(const tokens of [0,19,20,21]) {
    let n=0;
    const session=modelSession(env,{calls:4,http:4,tokens},async()=>reply(plan,'stop',++n===1?undefined:{}));
    const ask=()=>session.provider.complete([],[]);
    if(tokens>=20)await ask();
    const reason=tokens===21?/USAGE_MISSING/:/TOKEN_BUDGET/;
    await assert.rejects(ask(),reason);
    await assert.rejects(ask(),reason);
    assert.equal(n,tokens===21?2:tokens?1:0);
    assert.equal(session.report().promptTokens,tokens===21?null:tokens?13:0);
  }
  const s=modelSession({...env,WISH_TOOL_MODE:'text'},{calls:2,http:2,tokens:20},async()=>reply('bad'));
  await assert.rejects(s.provider.complete([], [tool]),/TOKEN_BUDGET/);
  assert.equal(s.report().http,1);
});

test('模型漏问关键供电条件被宿主拦截，不得记为模型澄清成功',async()=>{
  const result=await benchmarkModel(env,async()=>reply(plan));
  assert.equal(result.ok,false);
  assert.equal(result.cases.at(-1)?.failure,'HOST_CLARIFICATION');
  assert.equal(result.firstPass,1);
  assert.equal(result.finalPass,1);
});
