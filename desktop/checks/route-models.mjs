import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
const root=path.resolve('runtime/resources/app')
const src=fs.readFileSync(root+'/worker.mjs','utf8')
const {resolveProvider}=await import(pathToFileURL(root+'/core/src/agents/key-source.ts'))
const run=new Function('process','loadLocalRefs','health',src.slice(src.indexOf('const base='),src.indexOf('function get(path)'))+';return {profiles,select}')
const config={WISH_OPENAI_KEY:'test',WISH_OPENAI_BASE_URL:'https://example.invalid/v1',WISH_MODEL:'model-a',DEEPSEEK_API_KEY:'test',QWEN_TOKEN_PLAN_CN_API_KEY:'test'}
for(const profile of ['local/abc:1','qwen/qwen-plus','qwen/qwen-flash','deepseek/deepseek-chat','custom/example.invalid/model-a','forged']){
 const env={...config}
 const api=run({env},()=>({}),async()=>({profiles:api.profiles(['abc:1'])}))
 if(profile==='forged'){await assert.rejects(api.select(profile));continue}
 const choice=await api.select(profile)
 const actual=resolveProvider(env,()=>({}))
 assert.equal(actual.model,choice.model)
 const host=new URL(actual.baseUrl).hostname
 assert.equal(host,({'local':'127.0.0.1',qwen:'dashscope.aliyuncs.com',deepseek:'api.deepseek.com',custom:'example.invalid'})[profile.split('/')[0]])
 console.log(profile,'OK')
}
