import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {designBrief} from '../src/agents/design-brief.ts'
import {reject,type Gate} from '../src/agents/research/fact.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'
import type {ResearchPlan} from '../src/agents/research/plan.ts'
import type {OfficialSource} from '../src/agents/research/sources.ts'
import {selectPart,logicRequest,staticRequest} from '../src/agents/research/selection.ts'

const goal='单个双输入正逻辑异或门，2.8V 供电，同电源域静态 CMOS 轻载，推挽输出，SOT-23-5 封装'
const good=<T>(value:T):Gate<T>=>({ok:true,value,warnings:[]})
function candidate(family:string){
  const identity={manufacturer:'TI',mpn:family+'DBVR',package:'SOT-23-5'}
  const source={identity,family,sourceUrl:'doc',finalUrl:'doc',pdf:Buffer.from('private'),sha256:family.padEnd(64,'0'),cached:true,
    fetchedAt:new Date().toISOString(),order:{productPage:'order',locator:'meta',pkg:'SOT-23 (DBV)',code:'DBV',count:5,sha256:'b'.repeat(64)}}
  return {query:{...identity,family},source:good(source)}
}
const plan:ResearchPlan={brief:designBrief(goal),ref:'U1',design:{title:'Logic',questions:[],modules:['logic'],
  parts:[{ref:'U1',query:'逻辑门',purpose:'功能'},{ref:'J1',query:'header',purpose:'接口'}]},candidates:['A100','B200'].map(candidate)}
const reading={pins:['B','A','GND','Y','VCC'],minV:2.6,maxV:5.2,nf:47,logic:'XOR',drive:'push-pull'}
const proof=[1,2].map(page=>Array.from({length:10},(_,i)=>({page,line:i+1})))
const read=async(s:OfficialSource)=>good({reading:{...reading,minV:s.family==='B200'?1.9:2.6},proof})
function lib({identity,family}:OfficialSource):LibraryMatch{
  return {...identity,lcsc:family==='B200'?'C22222':'C11111',libraryUuid:'lib',deviceUuid:'device'+family,
    symbolUuid:'symbol',footprintUuid:'footprint',pads:5,pins:reading.pins.map((name,i)=>({name,number:String(i+1)}))}
}
const library=async(s:OfficialSource[])=>s.map(x=>good(lib(x)))

test('组合逻辑沿用静态供电限制，不能伪装成单个门',()=>{
  const text=goal.replace('单个双输入正逻辑异或门','采样许可逻辑板')
  const req=staticRequest(designBrief(text))
  assert(req.ok)
  assert.deepEqual(req.value,{supplyV:2.8,package:'SOT-23-5'})
  assert(!logicRequest(designBrief(text)).ok)
  for(const bad of ['跨电源域','5V 供电','开漏输出','500mA','高速','SOT-23-6','稳压','非静态'])
    assert(!staticRequest(designBrief(text+'，'+bad)).ok,bad)
})

test('CLI --verify 明确启用库核对，超范围目标在任何请求前拦截',()=>{
  const r=spawnSync(process.execPath,['src/cli.ts','agent','research','跨域高速逻辑，3V 供电','--online','--verify'],{
    encoding:'utf8',env:{...process.env,WISH_PROVIDER:'compatible',WISH_MODEL:'fixture',WISH_OPENAI_BASE_URL:'http://127.0.0.1:1/v1',WISH_OPENAI_KEY:'fixture'}})
  assert.equal(r.status,1)
  const report=JSON.parse(r.stdout)
  assert.equal(report.status,'BLOCKED')
  assert.equal(report.http,0)
  assert.equal(report.issues[0].code,'NEED_INPUT')
})

test('需求以用户原话为准，不从候选反推功能、电源域或负载',()=>{
  for(const [cn,en] of Object.entries({与:'AND',或:'OR',异或:'XOR',同或:'XNOR',与非:'NAND',或非:'NOR'})){
    const request=logicRequest(designBrief(goal.replace('异或',cn)))
    assert(request.ok&&request.value.logic===en)
  }
  for(const g of ['模拟放大器，2.8V 供电',goal+'，或门也可以',goal+'，5V 供电',goal+'，要求开漏',goal+'，负载 500mA',
    goal.replace('同电源域','跨电源域'),goal.replace('静态','高速'),goal.replace('轻载','重载'),goal.replace('双输入','四输入'),
    goal.replace('推挽','非推挽'),goal.replace('异或门','非异或门'),goal.replace('2.8V','2.8V±10%')]){
    assert(!logicRequest(designBrief(g)).ok,g)
  }
})

test('只在全部电气检查后打开一次库，按较小一侧的电源余量排序并报告未验证内容',async()=>{
  const calls:string[]=[]
  const r=await selectPart(plan,async s=>{calls.push(s.family);return read(s)},async rows=>{calls.push('batch'+rows.length);return library(rows)})
  assert.deepEqual(calls,['A100','B200','batch2'])
  assert(r.ok)
  assert.equal(r.value.selected.library.mpn,'B200DBVR')
  assert.equal(r.value.reasons.supplyV,2.8)
  assert.deepEqual(r.value.reasons.verified.map(v=>v.lowerHeadroomV).sort(),[0.2,0.9])
  assert.equal(r.value.selected.reading.nf,47)
  assert.deepEqual(r.value.selected.proof,proof)
  assert.doesNotMatch(JSON.stringify(r.value),/private|Buffer|"pdf"/)
})

test('证据不足、超范围或目标不符不触及 EDA，缺失、冲突的锁料与禁用项无法继续',async()=>{
  const stop=async()=>{throw Error('不得调取官方库')}
  for(const mod of [{minV:3},{maxV:2.7},{logic:'OR'},{drive:'open-drain'},{pins:reading.pins.slice(1)},
    {pins:['A','B','Y','VDD','GND']},{nf:0}]){
    const r=await selectPart(plan,async()=>good({reading:{...reading,...mod},proof}),stop)
    assert(!r.ok)
  }
  for(const p of [{...plan,candidates:plan.candidates.slice(0,1)}, {...plan,candidates:[candidate('A100'),candidate('A100')]},
    {...plan,brief:designBrief(goal+'，指定 B200DBVR')},{...plan,brief:designBrief(goal+'，禁用 B200DBVR')}]){
    const r=await selectPart(p,stop,stop)
    assert(!r.ok)
  }
  const r=await selectPart(plan,async()=>reject('TOKEN_BUDGET','/evidence','operator','用量超限'),stop)
  assert(!r.ok&&r.issues[0].code==='TOKEN_BUDGET')
})

test('拒绝截断或乱序的批量回执、互换脚位和封装，不能默默换掉锁定器件',async()=>{
  for(const mutate of [(x:LibraryMatch)=>({...x,mpn:'OTHER'}),(x:LibraryMatch)=>({...x,pads:6}),
    (x:LibraryMatch)=>({...x,package:'TSOT-23-5'}),(x:LibraryMatch)=>({...x,pins:x.pins.map(p=>({...p,name:p.name==='Y'?'A':p.name}))})]){
    const r=await selectPart(plan,read,async rows=>rows.map(x=>good(mutate(lib(x)))))
    assert(!r.ok)
  }
  for(const op of [(s:OfficialSource[])=>s.slice(1),(s:OfficialSource[])=>s.slice().reverse()]){
    assert(!(await selectPart(plan,read,s=>library(op(s)))).ok)
  }
  const p={...plan,brief:designBrief(goal+'，指定 B200DBVR'),candidates:[candidate('B200')],
    design:{...plan.design,parts:[{...plan.design.parts[0],query:'B200DBVR'},plan.design.parts[1]]}}
  assert((await selectPart(p,read,library)).ok)
  assert(!(await selectPart({...p,candidates:[candidate('A100')]},read,library)).ok)
})

test('单个封装冲突保留证据并排除该项，库内禁用编号也不得参与比较',async()=>{
  for(const banned of [false,true]){
    const p=banned?{...plan,brief:designBrief(goal+'，禁用 C22222')}:plan
    const r=await selectPart(p,read,async s=>s.map((x,i)=>i===1&&!banned?reject('PART_MISMATCH','/package','research','封装冲突'):good(lib(x))))
    assert(r.ok)
    assert.equal(r.value.selected.library.mpn,'A100DBVR')
    assert.equal(r.value.reasons.verified.length,1)
    assert(r.warnings.some(w=>w.path.includes('/candidates/1/')))
  }
})
