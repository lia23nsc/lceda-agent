import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {resolveProvider,acceptanceModelId} from '../src/agents/key-source.ts'
import {modelSession} from '../src/agents/model-session.ts'
import {researchProvider,type Budget} from '../src/agents/research/propose.ts'

const file=join(mkdtempSync(join(tmpdir(),'profiles-')),'profiles.json')
const custom={id:'work',provider:'compatible',model:'vendor/one',baseUrl:'https://example.invalid/v1/',keyEnv:'WORK_KEY',mode:'text'}
const env={WISH_PROVIDER:'profile:work',WISH_PROFILES_FILE:file,WORK_KEY:'sample',DEEPSEEK_API_KEY:'other'}
const save=(rows:unknown[])=>writeFileSync(file,JSON.stringify(rows))
const bailian={id:'bailian-ds',provider:'qwen',model:'deepseek-v4.1-flash',keyEnv:'DASHSCOPE_API_KEY'}
const dashscope='https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
const account={...env,WISH_PROVIDER:'profile:'+bailian.id,QWEN_TOKEN_PLAN_CN_API_KEY:crypto.randomUUID(),WISH_MODEL:'other-model'}

test('百炼托管 DeepSeek 缺少指定凭据或请求失败时停止，不切换账号或输出原文',async()=>{
  save([bailian])
  assert.throws(()=>resolveProvider(account,()=>({})),/缺少凭据/)
  const key=crypto.randomUUID(),urls:string[]=[]
  const s=modelSession({...account,DASHSCOPE_API_KEY:key},{calls:2,http:3},async url=>{
    urls.push(String(url))
    return new Response('private-error '+key,{status:401})
  })
  await assert.rejects(s.provider.complete([{role:'user',content:'private-input'}],[]),{message:'HTTP_401'})
  assert.deepEqual(urls,[dashscope])
  const report=s.report()
  assert.deepEqual([report.calls,report.http,report.promptTokens],[1,1,null])
  assert.doesNotMatch(JSON.stringify(report),new RegExp(`private-|${key}|aliyuncs`))
})

test('百炼 DeepSeek 命名配置固定路由与工具模式，文本纠正按实际请求累计用量',async()=>{
  const tool={name:'read_fixture',title:'test',description:'test',inputSchema:{type:'object' as const},
    implemented:true,idempotent:true,async handler(){throw Error('工具不应执行')}}
  for(const mode of ['native','text']){
    save([{...bailian,mode}])
    const key=crypto.randomUUID(),native=mode==='native'
    const config={...account,DASHSCOPE_API_KEY:key,WISH_TOOL_MODE:native?'text':'native'}
    let requests=0
    const s=modelSession(config,{calls:1,http:2},async(url,init)=>{
      assert.equal(String(url),dashscope)
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+key)
      const body=JSON.parse(String(init?.body))
      assert.equal(body.model,bailian.model)
      assert.equal(body.tools?.[0]?.function.name,native?tool.name:undefined)
      requests++
      const message=native?{content:null,tool_calls:[{id:'one',function:{name:tool.name,arguments:'{}'}}]}:
        {content:requests===1?'private-reply':JSON.stringify({tool:tool.name,input:{}})}
      return Response.json({choices:[{message,finish_reason:native?'tool_calls':'stop'}],usage:{prompt_tokens:7,completion_tokens:3}})
    })
    const result=await s.provider.complete([{role:'user',content:'private-input'}],[tool])
    assert.deepEqual(result.toolCalls.map(c=>c.name),[tool.name])
    const r=s.report(),n=native?1:2
    assert.deepEqual([r.mode,r.calls,r.http,requests,r.usageReports,r.promptTokens,r.completionTokens],[mode,1,n,n,n,7*n,3*n])
    assert.ok(r.model.startsWith('qwen:'+bailian.model+(native?'@':':text-tools@')))
    assert.doesNotMatch(JSON.stringify(r),new RegExp(`private-|${key}|aliyuncs`))
  }
})

test('explicit profiles route by account, endpoint and mode without mutating environment',async()=>{
  save([custom,{id:'lab',provider:'ollama',model:'local:7b'},...['openai','deepseek','qwen'].map(provider=>({provider,id:provider,keyEnv:'WORK_KEY',model:'abc'}))])
  const b:Budget={mode:'native',http:0,extract:0,plan:0,events:[]}
  const p=researchProvider(b,env,async(url,init)=>{
    assert.equal(String(url),'https://example.invalid/v1/chat/completions')
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer sample')
    assert.equal(JSON.parse(String(init?.body)).model,custom.model)
    return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{}'}}]})
  })
  await p.complete([{role:'user',content:'hello'}],[])
  assert.equal(b.mode,'text')
  assert.equal(b.http,1)
  const select=(id:string)=>resolveProvider({...env,WISH_PROVIDER:'profile:'+id})
  assert.equal(select('lab').baseUrl,'http://127.0.0.1:11434/v1')
  for(const [id,host] of Object.entries({qwen:'dashscope.aliyuncs.com',deepseek:'api.deepseek.com',openai:'api.openai.com'}))
    assert.equal(new URL(select(id).baseUrl).hostname,host)
  assert.doesNotMatch(acceptanceModelId(select('work')),/example.invalid|sample/)
  assert.equal(env.WISH_PROVIDER,'profile:work')
})
test('invalid profiles stop before transport and never fall back',()=>{
  const withUser=new URL(custom.baseUrl)
  withUser.username='example'
  for(const rows of [[],[custom,custom],...[
    {keyEnv:'MISSING'},{apiKey:'private'},{mode:'typo'},{model:' '},{provider:'bad'},
    {baseUrl:'http://remote.invalid'},{baseUrl:withUser.href},{baseUrl:'https://host.invalid/?token=private'}
  ].map(p=>[{...custom,...p}])]){
    save(rows)
    assert.throws(()=>resolveProvider(env),e=>!String(e).includes('private'))
  }
  assert.throws(()=>resolveProvider({WISH_PROVIDER:'compatible',WISH_OPENAI_BASE_URL:custom.baseUrl,WISH_OPENAI_KEY:'test'}),/WISH_MODEL/)
})
test('research and acceptance entries use shared selection',()=>{
  for(const name of ['research-cross','research-can','research-filter','research-design','p12-accept','p13-accept']){
    const source=readFileSync(new URL('../scripts/'+name+'.ts',import.meta.url),'utf8')
    assert.doesNotMatch(source,/WISH_PROVIDER:|WISH_MODEL:|WISH_TOOL_MODE:/)
  }
})
test('same provider accounts stay isolated, error responses and key fragments stay private',async()=>{
  save([custom,{...custom,id:'second',keyEnv:'SECOND_KEY',mode:'native'}])
  const secret=crypto.randomUUID()
  for(const status of [401,200]){
    const selected=resolveProvider({...env,WISH_PROVIDER:'profile:second',SECOND_KEY:secret},undefined,async(_,init)=>{
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+secret)
      assert.equal(init?.redirect,'error')
      return new Response('reflected '+secret,{status})
    })
    assert.equal(selected.toolMode,'native')
    assert(!selected.source.includes(secret.slice(0,5)))
    await assert.rejects(selected.provider.complete([{role:'user',content:'hello'}],[]),e=>
      !String(e).includes(secret)&&/401|JSON/.test(String(e)))
  }
})
