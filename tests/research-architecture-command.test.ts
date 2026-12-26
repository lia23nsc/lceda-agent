import {chooseModulePart,type ReviewedPart} from '../src/agents/research/module-selection.ts'
import type {SelectedModule} from '../src/agents/research/module-compile.ts'
import {planModuleDesign,type ModuleHost,type ModuleReview} from '../src/agents/research/module-plan.ts'
import {bindIntent,parseTask} from '../src/agents/research/architecture.ts'
import type {UserEvidence} from '../src/agents/research/request.ts'
import {digestPlan} from '../src/agents/research/run.ts'
import {modelSession} from '../src/agents/model-session.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const env={...process.env,WISH_PROVIDER:'compatible',WISH_MODEL:'offline',WISH_OPENAI_KEY:'test',
  WISH_OPENAI_BASE_URL:'http://127.0.0.1:1/v1',WISH_CONFIRMED_CLAIMS:'',WISH_RESEARCH_SOURCES_FILE:''}
const goal='外供控制板'
const raw={version:1,taskId:'test',revision:1,goal,locks:[],claims:[],sourceSetId:'set'}
function run(data:unknown,...args:string[]){
  const file=join(mkdtempSync(join(tmpdir(),'arch-')),'task.json')
  writeFileSync(file,JSON.stringify(data))
  return spawnSync(process.execPath,['src/cli.ts','agent','research',goal,'--online','--architecture',file,...args],
    {env,encoding:'utf8',windowsHide:true})
}
test('架构入口先校对原文和未确认参数，不发请求或写工程',()=>{
  for(const [data,code] of [[raw,'NEED_INPUT'],[{...raw,goal:'其他'},'INPUT_INVALID']]){
    const r=run(data)
    assert.equal(r.status,1)
    assert(r.stdout.includes('BLOCKED'),'缺少架构阻塞报告')
    const report=JSON.parse(r.stdout)
    assert.deepEqual([report.calls,report.http,report.projectWritten,report.issues[0].code],[0,0,false,code])
  }
  for(const flag of ['--verify','--system','--catalog']){
    const r=run(raw,flag,...flag==='--verify'?[]:['out'])
    assert(r.status!==0&&!r.stdout.includes('ARCHITECTURE_PLANNED'))
  }
})

test('网表请求缺少宿主资料注册表时必须明确阻断',()=>{
  const result=run(raw,'--netlist')
  assert.equal(result.status,1)
  assert.match(result.stdout,/SOURCE_UNVERIFIED/)
  assert.equal(JSON.parse(result.stdout).projectWritten,false)
})

test('注册表变动不能跨模型请求复用，缺少库适配时零请求',async t=>{
  const original=process.env.WISH_RESEARCH_SOURCES_FILE
  t.after(()=>{if(original===undefined)delete process.env.WISH_RESEARCH_SOURCES_FILE
    else process.env.WISH_RESEARCH_SOURCES_FILE=original})
  const file=join(mkdtempSync(join(tmpdir(),'sets-')),'sources.json')
  const source={id:'set',catalog:[],profiles:[{manufacturer:'Demo',hosts:['demo.invalid'],url:'https://demo.invalid',format:'rows'}],
    documentIds:['doc'],policyIds:['policy'],expiresAtMs:1000}
  writeFileSync(file,JSON.stringify({version:1,sets:[source]}))
  process.env.WISH_RESEARCH_SOURCES_FILE=file
  const claims:UserEvidence[]=[]
  const add=(path:string,value:string|number)=>claims.push({id:path,taskId:'test',revision:1,path,value,origin:{kind:'confirmation'}})
  add('/rail/minMv',3200);add('/rail/maxMv',3400);add('/rail/limitMa',100)
  const endpoints=[{node:'s',role:'out'},{node:'m',role:'in'},{node:'r',role:'in'}]
  const nodes=endpoints.map(({node:id},i)=>{
    const kind=['supply','controller','reset'][i]!
    add('/nodes/'+id+'/kind',kind);add('/nodes/'+id+'/functionText',id)
    add('/links/v/endpoints/'+i+'/node',id);add('/links/v/endpoints/'+i+'/role',endpoints[i]!.role)
    return {id,kind,functionText:id}
  })
  add('/links/v/kind','power')
  add('/links/reset/kind','RESET')
  const reset=[{node:'r',role:'out'},{node:'m',role:'in'}]
  for(const [i,e] of reset.entries()){
    add('/links/reset/endpoints/'+i+'/node',e.node)
    add('/links/reset/endpoints/'+i+'/role',e.role)
  }
  const task=parseTask({...raw,claims},goal,new Map(claims.map(c=>[c.id,c])))
  assert(task.ok)
  const draft={nodes,links:[{id:'v',kind:'power',endpoints},{id:'reset',kind:'RESET',endpoints:reset}],ports:[],claimRefs:claims.map(c=>({path:c.path,ids:[c.id]})),unresolved:[]}
  const bound=bindIntent(task.value,draft);assert(bound.ok,JSON.stringify(bound))
  const session=modelSession({...env,WISH_OPENAI_BASE_URL:"https://example.invalid/v1"},{calls:4,http:4,tokens:12000},async()=>Response.json({usage:{prompt_tokens:20,completion_tokens:50},
    choices:[{finish_reason:'stop',message:{content:JSON.stringify(draft)}}]}))
  const noHost=await planModuleDesign(task.value,session.provider,()=>{},undefined,()=>10)
  assert(!noHost.ok&&session.report().calls===0)
  // Synthetic read-only receipts. Contacts derive from pin functions, never a supplied netlist.
  const host:ModuleHost=async(_task,graph)=>{
    const library=new Map<string,ReviewedPart['library']>(),approved=new Map<string,string>()
    const selected:SelectedModule[]=[]
    const reviews=new Map<string,ModuleReview>()
    for(const [i,node] of nodes.entries()){
      const ref='U'+(i+1)
      const roles=i===0?['VCC','GND']:['VCC','GND','RESET']
      const queries=['A','B'].map(family=>({manufacturer:'Demo',mpn:family+i+'-R',family,package:'P'}))
      const set={version:1 as const,nodeId:node.id,architectureSha256:digestPlan(graph),requirementsSha256:digestPlan(node),
        queries,origin:'catalog' as const,locked:false}
      const needs={minMv:3200,maxMv:3400,limitMa:100,now:10,lock:null,preferred:null,package:'P',
        requiredPins:roles,limits:{},features:{}}
      const parts:ReviewedPart[]=queries.map(({manufacturer,mpn,package:pkg})=>{
        const identity={manufacturer,mpn,package:pkg}
        const pins=roles.map((role,k)=>({number:String(k+1),label:role,role,policy:'connect' as const,evidenceIds:[mpn+role]}))
        const values={vccOperatingMinMv:3000,vccOperatingMaxMv:3600,currentOperatingMaxMa:10}
        const limits=Object.fromEntries(Object.entries(values).map(([k,value])=>[k,{fact:{source:'rule' as const,value},evidenceIds:[mpn+k]}]))
        const evidence=[...roles,...Object.keys(values)].map(k=>({id:mpn+k,kind:'manufacturer' as const,raw:k,
          field:roles.includes(k)?'pins/'+(roles.indexOf(k)+1):k,unit:null,documentId:'doc',page:1,locator:'row',conditions:['active'],inputs:[]}))
        return {device:{version:1,identity,documentIds:['doc'],pins,limits,requirements:{},evidence},
          library:{...identity,pads:pins.length,pins:pins.map(p=>({name:p.label,number:p.number})),libraryUuid:'l',deviceUuid:mpn,symbolUuid:'s',footprintUuid:'f',lcsc:'C12345'},
          documents:[{id:'doc',identity,sourceUrl:'https://demo.invalid',finalUrl:'https://demo.invalid',revision:'1',
            sha256:'a'.repeat(64),bytes:1,parserVersion:'1',fetchedAt:'2025-01-01'}],
          requirementsSha256:set.requirementsSha256,checkedAtMs:1,expiresAtMs:500}
      })
      reviews.set(node.id,{set,parts,needs,sha256:digestPlan({set,parts,req:needs})})
      const choice=chooseModulePart(set,parts,needs)
      assert(choice.ok)
      const part=parts.find(p=>p.library.mpn===choice.value.selectedId)!
      library.set(ref,part.library)
      const binding={nodeId:node.id,ref,candidateId:'K'+i,decisionSha256:digestPlan(choice.value),pins:part.device.pins,
        actual:part.library.pins,contacts:part.device.pins.map(({number,role})=>({number,role,linkId:role==='RESET'?'reset':'v'}))}
      selected.push(binding)
      approved.set(binding.decisionSha256,digestPlan({item:part.library,selected:binding}))
    }
    const rated=(value:number)=>({fact:{source:'rule' as const,value},evidenceIds:['doc']})
    const pin=(k:string)=>({fact:{source:'rule' as const,value:[k]},evidenceIds:['lib']})
    const terminal=(ref:string)=>({ref,rail:'VCC',pin:pin('1'),groundPin:pin('2')})
    const tree={ambientC:rated(25),sources:[{...terminal('U1'),minMv:rated(3200),maxMv:rated(3400),limitMa:rated(100)}],
      loads:selected.slice(1).map(p=>({...terminal(p.ref),minMv:rated(3000),maxMv:rated(3600),loadMa:rated(10),count:rated(0),bypassNf:rated(0)})),
      caps:[],regulators:[]}
    const evidence=new Map<string,'library'|'manufacturer'>([['lib','library'],['doc','manufacturer']])
    for(const p of selected)for(const pin of p.pins)evidence.set(pin.evidenceIds[0]!,'manufacturer')
    return {ok:true,value:{selected,reviews,limits:{tree,library,approved,index:{evidence,buses:new Map()},branches:[]}},warnings:[]}
  }
  const pass=await planModuleDesign(task.value,session.provider,()=>{},host,()=>10)
  assert(pass.ok,JSON.stringify(pass))
  assert.deepEqual(pass.value.design.compiled.wiring.nets.find(n=>n.name.endsWith('_RESET'))?.pins,['U2.3','U3.3'])
  const drift:ModuleHost=async(_task,_graph,sha)=>{
    assert.equal(sha,digestPlan(source))
    writeFileSync(file,JSON.stringify({version:1,sets:[{...source,expiresAtMs:2000}]}))
    return {ok:true,value:{selected:[],reviews:new Map(),limits:{library:new Map(),approved:new Map(),
      index:{evidence:new Map(),buses:new Map()},branches:[],tree:{sources:[],loads:[],caps:[],regulators:[],
        ambientC:{fact:{source:'unknown',value:null},evidenceIds:[]}}}},warnings:[]}
  }
  const result=await planModuleDesign(task.value,session.provider,()=>{},drift,()=>10)
  assert(!result.ok&&result.issues[0]?.code==='SOURCE_CONFLICT',JSON.stringify([result,session.report()]))
  assert.equal(session.report().calls,2)
})

test('未提供资料页索引时不创建嘉立创窗口',async()=>{
  const old=process.env.WISH_RESEARCH_PAGES_FILE
  delete process.env.WISH_RESEARCH_PAGES_FILE
  const {configuredModuleHost}=await import('../src/agents/research/module-host.ts')
  assert.equal(configuredModuleHost(),undefined)
  if(old===undefined)delete process.env.WISH_RESEARCH_PAGES_FILE
  else process.env.WISH_RESEARCH_PAGES_FILE=old
})
