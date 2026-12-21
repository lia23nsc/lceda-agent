import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {resolveProvider,acceptanceModelId} from '../src/agents/key-source.ts'
import {researchProvider,type Budget} from '../src/agents/research/propose.ts'

const file=join(mkdtempSync(join(tmpdir(),'profiles-')),'profiles.json')
const custom={id:'work',provider:'compatible',model:'vendor/one',baseUrl:'https://example.invalid/v1/',keyEnv:'WORK_KEY',mode:'text'}
const env={WISH_PROVIDER:'profile:work',WISH_PROFILES_FILE:file,WORK_KEY:'sample',DEEPSEEK_API_KEY:'other'}
const save=(rows:unknown[])=>writeFileSync(file,JSON.stringify(rows))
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
