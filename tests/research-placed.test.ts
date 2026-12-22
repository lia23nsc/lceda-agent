import test from 'node:test'
import assert from 'node:assert/strict'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {frozenIds,verifyPlaced} from '../src/agents/research/placed.ts'

const ctx={sessionId:'offline',projectId:'project',pageUuid:'page'}
function fixture(){
  const identity={mpn:'DEMO',manufacturer:'Demo',package:'P'}
  const pins=['A','B'].map((name,i)=>({name,number:String(i+1)}))
  const candidate:Candidate={id:'K1',identity,source:'system',query:'DEMO',purpose:'接口',
    pins:pins.map(p=>({number:p.number,label:p.name,role:p.name,policy:'connect',evidenceIds:['e']}))}
  const parts=['J1','J2'].map(ref=>({ref,spec:'K1',pins:{1:'A',2:'B'}}))
  const result=compileProposal({parts},{candidates:[candidate],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(result.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',libraryUuid:'system',deviceUuid:'device',
    symbolUuid:'symbol',footprintUuid:'footprint',pads:2,pins}]))
  const link=(uuid:string)=>({libraryUuid:'system',uuid,owner:'private-owner'})
  const current={uuid:ctx.projectId,user:'private-user'},doc={uuid:ctx.pageUuid,parentProjectUuid:ctx.projectId}
  const components=parts.map(({ref})=>({primitiveId:ref,designator:ref,component:link('device'),symbol:link('symbol'),
    footprint:link('footprint'),manufacturer:'Demo',manufacturerId:'DEMO',supplier:'LCSC',supplierId:'C1',otherProperty:'private-data'}))
  const actual=pins.map(p=>({pinNumber:p.number,pinName:p.name,private:'private-pin'}))
  const eda={dmt_Project:{getCurrentProjectInfo:()=>current},dmt_SelectControl:{getCurrentDocumentInfo:()=>doc},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true})},sch_PrimitiveComponent:{
      getAll:(kind:string)=>{assert.equal(kind,'part');return components},getAllPinsByPrimitiveId:(_:string)=>actual}}
  const read=async(code:string)=>new Function('eda','return (async()=>{'+code+'})()')(eda)
  return {verified:{compiled:result.value,library},components,actual,current,doc,eda,read}
}

test('原理图只接受与系统查库相同的审核厂商别名',async()=>{
  for(const [expected,actual] of [['STMicroelectronics','ST(意法半导体)'],['Sensirion','Sensirion(盛思锐)']]){
    const f=fixture()
    for(const [ref,d] of f.verified.library){
      d.manufacturer=expected
      f.verified.compiled.mapping.get(ref)!.identity.manufacturer=expected
    }
    for(const p of f.components)p.manufacturer=actual
    await verifyPlaced(ctx,f.verified,f.read)
    f.components[0].manufacturer+=' Another'
    await assert.rejects(verifyPlaced(ctx,f.verified,f.read))
  }
})

test('保存和重开分别读取，按位号与实际脚号校验，回执不含账户、私有属性或会话信息',async()=>{
  const f=fixture()
  const saved=await verifyPlaced(ctx,f.verified,f.read)
  f.components.reverse()
  f.actual.reverse()
  const reopened=await verifyPlaced({...ctx,sessionId:'reopen'},f.verified,f.read)
  assert.deepEqual(reopened,saved)
  assert.deepEqual(saved.parts.map(p=>p.ref),['J1','J2'])
  assert.equal(saved.parts[0].pins.length,2)
  assert.doesNotMatch(JSON.stringify(saved),/private|offline|reopen/)
})

test('工程别名在同一批实例中必须与源库身份一一对应，允许同料复用',async()=>{
  for(const change of ['none','source','alias']){
    const f=fixture()
    const bindings=new Map(f.components.map((p,i)=>{
      const ref=p.designator,d=f.verified.library.get(ref)!
      d.deviceUuid=(i&&change==='source'?'b':'a').repeat(32)
      d.symbolUuid='c'.repeat(32)
      d.footprintUuid='d'.repeat(32)
      p.component.uuid=(i&&change==='alias'?'2':'1').repeat(16)
      p.symbol.uuid='3'.repeat(16)
      p.footprint.uuid='4'.repeat(16)
      const instance={libraryUuid:d.libraryUuid,deviceUuid:p.component.uuid,symbolUuid:p.symbol.uuid,footprintUuid:p.footprint.uuid}
      return [ref,{componentId:p.primitiveId,frozen:frozenIds(d),instance}]
    }))
    const result=verifyPlaced(ctx,f.verified,f.read,bindings)
    if(change==='none')await result
    else await assert.rejects(result,change)
  }
})

test('图页或工程切换、同步失败及读取过程中切页都不能形成有效回执',async()=>{
  for(const change of ['project','page','parent','sync','during']){
    const f=fixture()
    if(change==='project')f.current.uuid='private-project'
    if(change==='page')f.doc.uuid='wrong'
    if(change==='parent')f.doc.parentProjectUuid='wrong'
    if(change==='sync')f.eda.sch_Document.waitForAllDocsConsistent=()=>({ok:false})
    if(change==='during')f.eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId=id=>{
      if(id==='J2')f.doc.uuid='wrong'
      return f.actual
    }
    await assert.rejects(verifyPlaced(ctx,f.verified,f.read))
  }
  await assert.rejects(verifyPlaced(ctx,fixture().verified,async()=>{throw Error('private-cli')}),
    (e:Error)=>!e.message.includes('private'))
})

test('丢件、重号、同名换料、混用其他库或脚名错位均被重开复核拦截',async()=>{
  for(const change of ['missing','ref','id','device','symbol','footprint','library','mpn','lcsc','manufacturer','pin','number']){
    const f=fixture(),part=f.components[1]
    if(change==='missing')f.components.pop()
    if(change==='ref')part.designator='J1'
    if(change==='id')part.primitiveId='J1'
    if(change==='device')part.component.uuid='wrong'
    if(change==='symbol')part.symbol.uuid='wrong'
    if(change==='footprint')part.footprint.uuid='wrong'
    if(change==='library')part.symbol.libraryUuid='wrong'
    if(change==='mpn')part.manufacturerId='wrong'
    if(change==='lcsc')part.supplierId='C2'
    if(change==='manufacturer')part.manufacturer='wrong'
    if(change==='pin')f.actual[0].pinName='B'
    if(change==='number')f.actual[0].pinNumber='2'
    await assert.rejects(verifyPlaced(ctx,f.verified,f.read),change)
  }
})
