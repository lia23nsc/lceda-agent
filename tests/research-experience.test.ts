import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,readdirSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {designBrief} from '../src/agents/design-brief.ts'
import {rankExperience,rememberExperience} from '../src/agents/research/experience.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'
import {compileLogic} from '../src/agents/research/netlist.ts'
import {selectionReasons} from '../src/agents/research/reasons.ts'
import {selectPart} from '../src/agents/research/selection.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'

const now=Date.UTC(2026,0,10),week=7*86400000
const goal='单个双输入正逻辑异或门，2.8V 供电，同电源域静态 CMOS 轻载，推挽输出，SOT-23-5 封装。2.54mm 四针输入排针按 B、A、GND、VCC 排列，2mm 双针输出排针按 GND、Y 排列。按手册去耦。'
const options=()=>({dir:mkdtempSync(join(tmpdir(),'experience-')),clock:()=>now})
function candidate(family:string){
  const identity={manufacturer:'TI',mpn:family+'DBVR',package:'SOT-23-5'},pdf=Buffer.from('%PDF-private '+family+' %%EOF')
  const value={identity,family,sourceUrl:'doc',finalUrl:'doc',pdf,sha256:createHash('sha256').update(pdf).digest('hex'),cached:true,
    fetchedAt:new Date(now).toISOString(),order:{productPage:'order',locator:'meta '+identity.mpn,pkg:'SOT-23 (DBV)',code:'DBV',count:5,sha256:'b'.repeat(64)}}
  return {query:{...identity,family},source:{ok:true as const,value,warnings:[]}}
}
function sample(){
  const design={title:'私人标题',questions:[],modules:['逻辑与接口'],parts:[{ref:'U1',query:'逻辑门',purpose:'芯片'},
    {ref:'J1',query:'4P',purpose:'输入'},{ref:'J2',query:'2P',purpose:'输出'},{ref:'C1',query:'MLCC',purpose:'去耦'}]}
  const plan={brief:designBrief(goal),design,ref:'U1',candidates:['A100','B200'].map(candidate)}
  const {identity:{mpn},sha256}=plan.candidates[1].source.value
  const reading={pins:['B','A','GND','Y','VCC'],minV:2.6,maxV:5.2,nf:47,logic:'XOR',drive:'push-pull'}
  const part=(n:number,names:string[]):LibraryMatch=>({manufacturer:'TI',mpn:n?'PART'+n:mpn,package:n?'P'+n:'SOT-23-5',
    lcsc:'C1000'+n,libraryUuid:'lib',deviceUuid:'d'+n,footprintUuid:'f'+n,symbolUuid:'s'+n,pads:names.length,
    pins:names.map((name,i)=>({name,number:String(i+1)}))})
  const selected={mpn,sha256,reading,library:part(0,reading.pins),proof:[1,2].map(page=>Array.from({length:10},(_,i)=>({page,line:i+1})))}
  const choice={ref:'U1',selected,reasons:selectionReasons([selected],mpn,2.8,'')}
  const common={source:'library' as const,description:'fixture',ratedMv:5000}
  const support:SupportMatch[]=[
    {...part(1,['1','2','3','4']),rating:{...common,kind:'header',count:4,pitchMm:2.54,ratedMa:1000}},
    {...part(2,['1','2']),rating:{...common,kind:'header',count:2,pitchMm:2,ratedMa:1000}},
    {...part(3,['1','2']),rating:{...common,kind:'bypass',nf:47,dielectric:'X7R',tolerancePct:10}}]
  const result=compileLogic({...plan,choice,support})
  assert(result.ok)
  const verified=result.value
  const parts=[...verified.library].map(([ref,{mpn,manufacturer,lcsc,pins,libraryUuid,deviceUuid,symbolUuid,footprintUuid}])=>
    ({ref,mpn,manufacturer,lcsc,pins,frozen:{libraryUuid,deviceUuid,symbolUuid,footprintUuid}}))
  const saved=structuredClone({projectId:'private-project',pageUuid:'page',sessionId:'save',parts,nets:verified.compiled.wiring.nets,erc:{errors:0,warnings:0}})
  const receipt={saved,reopened:{...structuredClone(saved),sessionId:'reopen'}}
  return {plan,choice,verified,receipt}
}

test('拒绝缺失、换件、非原页重开、逐脚漂移和任一阶段的 ERC 告警',()=>{
  const opts=options()
  for(const stage of ['saved','reopened'] as const){
    for(const mutate of [r=>r.erc.errors++,r=>r.erc.warnings++,r=>r.sessionId='',r=>r.pageUuid='other',r=>r.projectId='other',
      r=>r.parts.pop(),r=>r.parts[1].frozen.symbolUuid='wrong',r=>r.parts[0].lcsc='C9999',r=>r.parts[2].mpn='other',
      r=>r.parts[0].pins[1].name='GND',r=>r.nets[0].pins.pop(),r=>r.nets.push(r.nets[1])
    ] as ((r:ReturnType<typeof sample>['receipt']['saved'])=>unknown)[]){
      const {plan,choice,verified,receipt}=sample()
      mutate(receipt[stage])
      assert.equal(rememberExperience(plan,choice,verified,receipt,opts),false)
    }
  }
  const {plan,choice,verified,receipt}=sample()
  receipt.reopened.sessionId=receipt.saved.sessionId
  assert.equal(rememberExperience(plan,choice,verified,receipt,opts),false)
  assert.deepEqual(readdirSync(opts.dir),[])
})

test('入库重算选型与编译结果，拒绝供电越界、错用资料及被替换的核准方案',()=>{
  const opts=options()
  for(const change of [x=>x.choice.selected.reading.minV=3,x=>x.choice.selected.sha256='f'.repeat(64),
    x=>x.choice.selected.library.manufacturer='OTHER',x=>x.verified.compiled.mapping.get('U1')!.source='foreign',
    x=>x.plan.candidates[1].source.value.pdf[6]++,x=>x.plan.candidates[1].source.value.fetchedAt=new Date(now+1).toISOString()
  ] as ((x:ReturnType<typeof sample>)=>unknown)[]){
    const x=sample()
    change(x)
    assert.equal(rememberExperience(x.plan,x.choice,x.verified,x.receipt,opts),false)
  }
  assert.deepEqual(readdirSync(opts.dir),[])
})

test('用途、锁定、禁用、工作条件、订货行或手册变化以及过期时均不复用',()=>{
  const opts=options(),{plan,choice,verified,receipt}=sample()
  assert(rememberExperience(plan,choice,verified,receipt,opts))
  for(const g of [goal.replace('2.8V','3V'),goal.replace('异或','与'),goal.replace('SOT','TSOT'),goal+' 禁用 B200DBVR',goal+' 必须使用 A100DBVR']){
    assert.equal(rankExperience({...plan,brief:designBrief(g)},opts).experienceHits,0,g)
  }
  for(const change of [p=>p.design.parts[0].purpose='控制器',p=>p.candidates[0].query.family='B200',p=>p.candidates[1].source.value.order.sha256='c'.repeat(64),
    p=>p.candidates[1].source.value.order.count=6,p=>p.candidates[1].source.value.sha256='d'.repeat(64),p=>p.candidates[1].source.value.pdf[5]++,
    p=>p.candidates[1].source.value.fetchedAt=new Date(now-week).toISOString()
  ] as ((p:typeof plan)=>unknown)[]){
    const fresh=sample().plan
    change(fresh)
    assert.equal(rankExperience(fresh,opts).experienceHits,0)
  }
  for(const c of plan.candidates)c.source.value.fetchedAt=new Date(now+week).toISOString()
  assert.equal(rankExperience(plan,{...opts,clock:()=>now+week}).experienceHits,0)
})

test('命中只调整顺序，盲测隔离，当前核查可否决历史选择',async()=>{
  const opts=options(),{plan,choice,verified,receipt}=sample()
  assert.equal(rankExperience(plan,opts).experienceHits,0)
  assert.deepEqual(readdirSync(opts.dir),[])
  receipt.reopened.nets.reverse()
  receipt.reopened.parts[0].manufacturer='TI(德州仪器)'
  receipt.reopened.parts[1].pins.reverse()
  assert(rememberExperience(plan,choice,verified,receipt,opts))
  assert.equal(rankExperience(plan,{...opts,blind:true}).experienceHits,0)
  assert.equal(rankExperience(plan).experienceHits,0)
  const ranked=rankExperience(plan,opts)
  assert.equal(ranked.experienceHits,1)
  assert.deepEqual(ranked.candidates,[plan.candidates[1],plan.candidates[0]])
  assert.equal(plan.candidates[0].query.family,'A100')
  const calls:string[]=[]
  const result=await selectPart(ranked,async s=>{
    calls.push(s.family)
    return {ok:true,value:{reading:{...choice.selected.reading,minV:4},proof:choice.selected.proof},warnings:[]}
  },async()=>assert.fail('不合格器件不得查询官方库'))
  assert(!result.ok)
  assert.deepEqual(calls,['B200','A100'])
  const file=readdirSync(opts.dir,{recursive:true,encoding:'utf8'}).find(f=>f.endsWith('.json'))!
  assert.doesNotMatch(readFileSync(join(opts.dir,file),'utf8'),/私人标题|private|VCC|U1|引脚|芯片|异或门|\bnets\b/)
  writeFileSync(join(opts.dir,file),'bad')
  assert.equal(rankExperience(plan,opts).experienceHits,0)
})

test('缺少仓外目录或路径不可用时不写经验',()=>{
  const {plan,choice,verified,receipt}=sample()
  for(const dir of [undefined,import.meta.dirname,join(options().dir,'missing')]){
    assert.equal(rememberExperience(plan,choice,verified,receipt,{dir,clock:()=>now}),false)
    assert.equal(rankExperience(plan,{dir,clock:()=>now}).experienceHits,0)
  }
})
