import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {pcbFixture} from './research-pcb-fixture.ts'
import {routeBoard} from './research-pcb-route-fixture.ts'
import {boardRequest,buildPcb} from '../src/agents/research/pcb-project.ts'
import {boardReadCost} from '../src/agents/research/command.ts'

test('板框和端口配置只接收明确的机械条件，拒绝项目、模型或写入控制字段',async()=>{
  const {request:{board,ports}}=await pcbFixture(),raw={version:1,board,ports}
  for(const invalid of [null,{...raw,version:2},{...raw,projectId:'user'},{...raw,ports:[...ports,...ports]},
    {...raw,ports:[{ref:'J1',edge:'side'}]},{...raw,ports:[{ref:'U1',edge:'top'}]},
    {...raw,ports:[{...ports[0],reverse:'true'}]},{...raw,board:{...board,marginMil:-1}},
    {...raw,board:{...board,maxX:30}},{...raw,board:{...board,gapMil:NaN}},
    {...raw,board:{...board,width:2}},{...raw,board:{...board,minThermalMm:0}}])assert(!boardRequest(invalid).ok)
  assert.deepEqual(boardRequest(raw),{ok:true,warnings:[],value:{board,ports}})
})

test('只有完整的第二版规则才授权布线，拒绝含糊或不可执行的孔、网格和板边参数',async()=>{
  const {request:{board,ports},rules}=await routeBoard()
  const raw={version:2,board,ports,rules}
  for(const invalid of [{...raw,version:1},{...raw,rules:null},{...raw,rules:undefined},{...raw,repair:{}},
    ...[{signalMil:'7'},{viaHoleMil:rules.viaDiameterMil},{stepMil:0.0001},{groundMil:NaN},
      {powerMil:0},{edgeMil:9999},{clearanceMil:-1},{disableDrc:true}].map(r=>({...raw,rules:{...rules,...r}}))])
    assert(!boardRequest(invalid).ok)
  const parsed=boardRequest(raw)
  assert.deepEqual(parsed,{ok:true,warnings:[],value:{board,ports,rules}})
  raw.rules.signalMil=100
  assert(parsed.ok&&parsed.value.rules?.signalMil===7)
})

test('第三版仅接受显式回流条件，禁止由旧版本或附加字段开启制造导出',async()=>{
  const {request:{board,ports},rules}=await routeBoard()
  const ground={minNeckMil:6,maxReturnMil:80},raw={version:3,board,ports,rules,ground}
  for(const invalid of [{...raw,version:2},{...raw,version:1},{...raw,rules:null},{...raw,ground:null},
    {...raw,ground:{minNeckMil:6}},{...raw,export:true},{...raw,budget:{}},{...raw,review:{}},{...raw,physical:'VERIFIED'},
    ...[{minNeckMil:0},{minNeckMil:6.1},{maxReturnMil:NaN},
      {maxReturnMil:0},{maxReturnMil:'80'},{status:'passed'}].map(g=>({...raw,ground:{...ground,...g}}))])
    assert(!boardRequest(invalid).ok)
  const parsed=boardRequest(raw)
  assert.deepEqual(parsed,{ok:true,warnings:[],value:{board,ports,rules,ground}})
  ground.maxReturnMil=200
  assert(parsed.ok&&parsed.value.ground?.maxReturnMil===80)
})

test('三版机械输入都只接受顶层和顶层优先，旧输入不补写策略',async()=>{
  const {request:{board,ports},rules}=await routeBoard(),ground={minNeckMil:6,maxReturnMil:80}
  for(const [i,fields] of [{},{rules},{rules,ground}].entries()){
    const raw={version:i+1,board,ports,...fields}
    assert.deepEqual(boardRequest(raw),{ok:true,warnings:[],value:{board,ports,...fields}})
    for(const sides of ['top','prefer-top']){
      assert.deepEqual(boardRequest({...raw,sides}),{ok:true,warnings:[],value:{board,ports,...fields,sides}})
      assert(!boardRequest({...raw,sides,layer:2}).ok)
    }
    for(const sides of ['bottom',null,2,true,undefined,['top']])assert(!boardRequest({...raw,sides}).ok)
  }
})

test('回流仅允许显式非负绕行预算且不超过回流限距',async()=>{
  const {request:{board,ports},rules}=await routeBoard(),ground={minNeckMil:6,maxReturnMil:80}
  const raw={version:3,board,ports,rules,ground}
  for(const maxDetourMil of [0,0.5,80]){
    const g={...ground,maxDetourMil}
    assert.deepEqual(boardRequest({...raw,ground:g}),{ok:true,warnings:[],value:{board,ports,rules,ground:g}})
    assert(!boardRequest({...raw,ground:{...g,skipReturn:true}}).ok)
  }
  for(const maxDetourMil of [-1,80.01,NaN,Infinity,'20',null,undefined])
    assert(!boardRequest({...raw,ground:{...ground,maxDetourMil}}).ok)
})

test('独立 PCB 会话只导入一次，保存后关闭并在另一会话只读重开，关闭失败不得继续',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'pcb-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const fault of ['duplicate','mismatch','import','cleanup','reopened','ok','route','lost-route','drc','moved-before-route','no-pour']){
    const routing=['route','lost-route','drc','moved-before-route','no-pour'].includes(fault)
    const {target,components,pads,attrs,request:{board,ports},eda,state,read,events,rules,traces}=await routeBoard()
    const all=components.splice(0),metal=pads.splice(0),labels=attrs.splice(0),closed:string[]=[],dir=join(root,fault)
    let round=0,active=''
    Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
    Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
      getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
      openProject:(id:string)=>{state.project=id;state.active='a';return true}})
    Object.assign(eda.pcb_Document,{importChanges:()=>{
      events.push('import');components.push(...all);pads.push(...metal);attrs.push(...labels)
      if(fault==='import')throw Error('unknown')
      return true
    }})
    const io={list:async()=>[{sessionId:'user',status:'alive'},...(active?[{sessionId:active,status:'alive'}]:[])],
      open:async()=>{assert(!active);state.project='';if(++round===2&&fault==='reopened')pads[0].x++
        if(round===2&&fault==='moved-before-route')pads[0].x++
        if(round===2&&fault==='drc')state.fault='drc'
        if(round===3&&fault==='lost-route')traces.pop()
        return active=fault==='duplicate'?'user':'pcb'+round},
      close:async(id:string)=>{assert.equal(active,id);closed.push(id);if(fault!=='cleanup')active='';return {sessionId:id,status:'closed'}},
      invoke:async(id:string,code:string)=>{assert.equal(id,active);return read(code)}}
    const bound={...target,binding:{...target.binding,pcbUuid:fault==='mismatch'?'other':'pcb'}}
    const ground=fault==='no-pour'?{ground:{minNeckMil:6,maxReturnMil:80}}:{}
    const meter=boardReadCost(dir,bound,'simulation')
    const run=()=>buildPcb(bound,{board,ports,...(routing?{rules}:{}),...ground,...(fault==='route'?{sides:'top' as const}:{})},dir,io)
    const result=await meter.capture(run)
    if(fault==='cleanup'||fault==='ok'){
      const stats=meter.report()
      if(fault==='cleanup')assert.equal(stats,undefined,'关窗未证实，不计作完整样本')
      else{
        assert(stats,'已确认关闭的两次工程会话应有读图统计')
        assert.equal(stats.mode,'simulation')
        assert.deepEqual(stats.rows.map(row=>[row.stage,row.sourceReads]),[['import',3],['place',3],['save',2],['reopen',1]])
        assert(stats.rows.every(row=>row.version===1&&row.elapsedMs>=0&&row.invalidations===0))
        assert.deepEqual(Object.keys(stats).sort(),['mode','pages','rows'])
        assert.equal(stats.pages,bound.binding.pages.length)
        for(const {stage,...values} of stats.rows){
          assert.deepEqual(Object.keys(values).sort(),['elapsedMs','invalidations','netlistExports','pageActivations','sdkInvokes','sourceReads','version'])
          assert(Object.values(values).every(Number.isFinite),stage)
        }
        const path=join(dir,'closed-reopened.json'),closed=readFileSync(path,'utf8')
        for(const change of [{sessionId:'pcb1'},{projectId:'another'}]){
          writeFileSync(path,JSON.stringify({...JSON.parse(closed),...change}))
          assert.equal(meter.report(),undefined,'不采信错绑会话或工程')
        }
        writeFileSync(path,closed)
      }
    }
    if(result.ok)assert.equal(('placed' in result.value?result.value.placed:result.value).request.sides,fault==='route'?'top':'prefer-top')
    if(fault==='no-pour'){
      assert(!result.ok&&result.issues[0].code==='PCB_POUR_UNVERIFIED')
      assert(!existsSync(join(dir,'intent-pcb-fabrication.json')))
    }
    assert.equal(result.ok,fault==='ok'||fault==='route',fault+JSON.stringify(result.ok?'':result.issues))
    if(result.ok&&fault==='route')assert('route' in result.value&&result.value.drc===true&&result.value.ratlines===0)
    if(routing){
      assert.equal(events.includes('line'),fault!=='moved-before-route')
      assert.equal(existsSync(join(dir,'pcb-route-verified.json')),round===3)
      if(round===3){
        const intent=JSON.parse(readFileSync(join(dir,'intent-pcb-route.json'),'utf8'))
        if(fault==='no-pour')assert.equal(intent.returnRouting,'thermal')
        else assert(!Object.hasOwn(intent,'returnRouting'))
      }
    }
    assert.equal(existsSync(join(dir,'pcb-pass.json')),result.ok)
    assert(!existsSync(join(dir,'pcb-current.json'))&&!existsSync(join(dir,'pcb-files-verified.json')))
    assert.equal(events.filter(e=>e==='import').length,['duplicate','mismatch'].includes(fault)?0:1,fault+JSON.stringify(result.ok?'':result.issues))
    const savedRoute=['route','lost-route','no-pour'].includes(fault)
    assert.equal(events.filter(e=>e==='save').length,['duplicate','mismatch','import'].includes(fault)?0:savedRoute?2:1)
    assert.deepEqual(closed,['duplicate','mismatch'].includes(fault)?[]:['import','cleanup'].includes(fault)?['pcb1']:
      savedRoute?['pcb1','pcb2','pcb3']:['pcb1','pcb2'])
    if(!result.ok&&['duplicate','cleanup'].includes(fault))assert.equal(result.issues[0].code,'CLEANUP_PENDING')
    const opened=round
    await buildPcb(bound,{board,ports},dir,io)
    assert.equal(round,opened)
  }
})
