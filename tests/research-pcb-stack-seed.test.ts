import assert from 'node:assert/strict'
import test from 'node:test'
import {checkStackReading,stackGuard,verifyStackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import {seedFixture,stackPcbFixture} from './research-pcb-stack-seed-fixture.ts'

test('六八层副本按厂值、层数及每一内层校验，拒绝其他有效叠层替代',async()=>{
  for(const n of [6,8] as const){
    const {seed,current,owner,extra}=await stackPcbFixture(n),{projectId,pcbUuid,schematicUuid,pageUuid}=seed.target
    assert.equal(seed.saved.stack.count,n);assert(verifyStackSeed(seed).ok)
    const eda={...extra,dmt_Project:{getCurrentProjectInfo:()=>owner,getProjectInfo:()=>owner},
      dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:pcbUuid,parentProjectUuid:projectId})},
      dmt_Board:{getAllBoardsInfo:()=>[{pcb:{uuid:pcbUuid},schematic:{uuid:schematicUuid,page:[{uuid:pageUuid}]}}]}}
    const run=()=>Function('eda',`return (async()=>${stackGuard(seed)})()`)(eda)
    assert.deepEqual(await run(),current)
    current.stack.stackup.layers.at(-2)!.permittivity+=0.1
    await assert.rejects(run(),/stack/)
    Object.assign(current,seedFixture(n===6?8:6).current);await assert.rejects(run(),/stack/)
    assert(!verifyStackSeed({...seed,input:seedFixture(4).seed.input}).ok)
  }
})

test('副本须有匹配的独立保存重开、已核准四层及唯一图页、PCB、工程和归属',()=>{
  const {seed}=seedFixture(),verified=verifyStackSeed(seed)
  assert(verified.ok);assert.equal(verified.value.referenceContinuity,'UNVERIFIED')
  for(const edit of [(s:typeof seed)=>s.name='stack-probe-00000000-abc',(s:typeof seed)=>s.team='',
    (s:typeof seed)=>Object.assign(s,{name:[s.name]}),(s:typeof seed)=>Object.assign(s.target,{pageUuid:[s.target.pageUuid]}),
    (s:typeof seed)=>Object.assign(s.target,{sessionId:'stale'}),
    (s:typeof seed)=>s.target.pcbUuid=s.target.pageUuid,(s:typeof seed)=>s.target.pageUuid=s.target.schematicUuid,
    (s:typeof seed)=>s.target.projectId='f'.repeat(32),(s:typeof seed)=>s.reopened.sessionId=s.saved.sessionId,
    (s:typeof seed)=>s.saved.phys.pop(),(s:typeof seed)=>s.reopened.stack.layers[1].type='PLANE',
    (s:typeof seed)=>s.reopened.stack.stackup.layers[1].thickness+=0.001]){
    const other=structuredClone(seed);edit(other)
    assert(!verifyStackSeed(other).ok,String(edit));assert.throws(()=>stackGuard(other))
  }
})

test('仅在原副本已激活的 PCB 同次核对 SDK 层表、原文及身份，变动时拒绝后续写入',async()=>{
  for(const fault of ['owner','name','pcb','page','schematic','doc','version','header','status','duplicate','type','phys','stack','switch','valid']){
    const {seed,current,owner,head,extra}=seedFixture(),{projectId,pcbUuid,schematicUuid,pageUuid}=seed.target
    let active=pcbUuid,writes=0
    const eda={...extra,dmt_Project:{getCurrentProjectInfo:()=>owner,getProjectInfo:()=>owner},
      dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:active,parentProjectUuid:projectId})},
      dmt_Board:{getAllBoardsInfo:()=>[{pcb:{uuid:fault==='pcb'?'other':pcbUuid},
        schematic:{uuid:fault==='schematic'?'other':schematicUuid,page:[{uuid:fault==='page'?'other':pageUuid},{uuid:'later'}]}}]}}
    if(fault==='owner')owner.teamUuid='foreign'
    if(fault==='name')owner.friendlyName='foreign'
    if(fault==='doc')head.uuid='other'
    if(fault==='version')head.version=''
    if(fault==='header'){
      const read=extra.sys_FileManager.getDocumentSource
      extra.sys_FileManager.getDocumentSource=()=>read().replace('"DOCHEAD"','"DOCHEAD","ticket":"1"')
    }
    if(fault==='duplicate')current.stack.layers.push(...[3,3].map(id=>({id,type:'SILK',layerStatus:1})))
    if(fault==='status')current.stack.layers[1].layerStatus=0
    if(fault==='type')current.stack.layers[1].type='PLANE'
    if(fault==='phys')current.phys.pop()
    if(fault==='stack')current.stack.stackup.layers[1].lossTangent=1
    if(fault==='switch'){
      const read=extra.sys_FileManager.getDocumentSource
      extra.sys_FileManager.getDocumentSource=()=>{active='other';return read()}
    }
    const code=`const evidence=${stackGuard(seed)};write();return evidence;`
    const run=()=>Function('eda','write','return (async()=>{'+code+'})()')(eda,()=>writes++)
    if(fault==='valid'){
      const evidence=await run()
      assert.deepEqual(evidence,current)
      assert.deepEqual(checkStackReading(seed,'next',evidence),{...current,projectId,pcbUuid,sessionId:'next'})
      assert.throws(()=>checkStackReading(seed,'saved',evidence))
      assert.throws(()=>checkStackReading(seed,'reopened',evidence))
      assert.throws(()=>checkStackReading(seed,'next',{...evidence,phys:[]}))
      const foreign={...evidence,projectId:'other'}
      assert.throws(()=>checkStackReading(seed,'next',foreign))
    }else await assert.rejects(run(),Error,'failure expected: '+fault)
    assert.equal(writes,fault==='valid'?1:0,fault)
  }
})
