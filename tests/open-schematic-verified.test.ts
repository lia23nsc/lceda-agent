import test from 'node:test'
import assert from 'node:assert/strict'
import {schematic} from '../src/agents/open-schematic.ts'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'

const provider={id:'offline',complete:async()=>{throw Error('禁止模型重选')}}
const pins=[{number:'1',name:'A'},{number:'2',name:'B'}]
function example(unused=false){
  const identity={manufacturer:'Demo',mpn:'LINK',package:'P'}
  const c:Candidate={id:'K1',identity,source:'system',query:'LINK',purpose:'接口',
    pins:pins.map(({number,name})=>({number,label:name,role:name,policy:'connect',evidenceIds:['e']}))}
  if(unused)c.pins[1].policy='must-open'
  const parts=['J1','J2'].map(ref=>({ref,spec:c.id,pins:{1:'A',2:unused?'NC':'B'}}))
  const result=compileProposal({parts},{candidates:[c],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(result.ok)
  const library=new Map(parts.map(({ref},i)=>[ref,{...identity,lcsc:'C'+(i+1),pads:2,pins:structuredClone(pins),
    libraryUuid:'system',deviceUuid:'d'+ref,symbolUuid:'s'+ref,footprintUuid:'f'+ref}]))
  return {compiled:result.value,library}
}

function fixture(){
  const calls:string[]=[],inputs:Record<string,unknown>[]=[]
  const call=async(_:string,tool:string,input:Record<string,unknown>):Promise<Record<string,any>>=>{
    calls.push(tool)
    switch(tool){
      case 'eda_inspect':return {frame:{minX:0,minY:0,maxX:1170,maxY:830}}
      case 'eda_place':inputs.push(input);return {componentId:input.designator,designator:input.designator,
        deviceName:input.selectedName,lcsc:input.lcsc,frozen:input.frozen,placement:{x:input.x,y:input.y},
        pins:pins.map((p,i)=>({...p,at:[Number(input.x)+10*i,input.y]}))}
      case 'eda_wiring':return {wiringVerified:true,sheetVerified:true}
      case 'eda_review':return {scope:'sch',verdict:'pass',mustFix:[],blocked:[],schematic:{components:2,erc:{errors:0},singlePinNets:[]}}
      default:throw Error('禁止搜索 '+tool)
    }
  }
  return {calls,inputs,call}
}

test('锁定模式按位号传递精确库身份，同名器件不合并、不搜索、不请求模型',async()=>{
  const v=example(),{calls,inputs,call}=fixture()
  const result=await schematic('test',v.compiled.plan,provider,call,undefined,v)
  assert.deepEqual(calls,['eda_inspect','eda_place','eda_place','eda_wiring','eda_review'])
  assert.deepEqual(result.nets,v.compiled.wiring.nets)
  assert.deepEqual(inputs.map(r=>r.lcsc),['C1','C2'])
  assert.deepEqual(inputs[1].frozen,{libraryUuid:'system',deviceUuid:'dJ2',symbolUuid:'sJ2',footprintUuid:'fJ2'})
})

test('锁定设计缺件、错封装、错脚或编译结果被替换时零工程调用',async()=>{
  for(const change of ['missing','package','pin','footprint','wiring','plan','modified','spec']){
    const v=example(),{calls,call}=fixture(),last=v.library.get('J2')!
    const {plan,wiring}=structuredClone(v.compiled)
    if(change==='missing')v.library.delete('J2')
    if(change==='package')last.package='OTHER'
    if(change==='pin')last.pins[0].name='OTHER'
    if(change==='footprint')last.footprintUuid=''
    if(change==='wiring')wiring.nets[0].name='OTHER'
    if(change==='plan')plan.parts[1].query='OTHER'
    if(change==='modified')v.compiled.wiring.nets[0].name=wiring.nets[0].name='OTHER'
    if(change==='spec')v.compiled.parts[0].spec='OTHER'
    await assert.rejects(schematic('test',plan,provider,call,wiring,v))
    assert.deepEqual(calls,[])
  }
})

test('禁止把本应悬空的脚连接在名为 NC 的网络上',async()=>{
  const v=example(true),{calls,call}=fixture(),{plan,wiring}=v.compiled
  const valid=await schematic('test',plan,provider,fixture().call,wiring,v)
  assert.deepEqual(valid.nets,[{name:'A',pins:['J1.1','J2.1']}])
  wiring.nets.push({name:'NC',pins:wiring.unused.splice(0)})
  await assert.rejects(schematic('test',plan,provider,call,wiring,v))
  assert.deepEqual(calls,[])
})

test('放置回执错料、图元重复、库身份缺失或实际脚号错位均不允许连线',async()=>{
  for(const change of ['lcsc','symbol','missing','pins','id']){
    const v=example(),{calls,call}=fixture()
    await assert.rejects(schematic('test',v.compiled.plan,provider,async(s,t,i)=>{
      const r=await call(s,t,i)
      if(i.designator==='J2'){
        if(change==='lcsc')r.lcsc='C1'
        if(change==='symbol')r.frozen={...r.frozen,symbolUuid:'wrong'}
        if(change==='missing')delete r.frozen
        if(change==='pins')r.pins.forEach((p:{number:string})=>{p.number=p.number==='1'?'2':'1'})
        if(change==='id')r.componentId='J1'
      }
      return r
    },v.compiled.wiring,v))
    assert.deepEqual(calls,['eda_inspect','eda_place','eda_place'])
  }
})

test('首件脚位不符当即停止，不能继续放置后续器件',async()=>{
  const v=example(),{calls,call}=fixture()
  await assert.rejects(schematic('test',v.compiled.plan,provider,async(s,t,i)=>{
    const r=await call(s,t,i)
    if(i.designator==='J1')r.pins[0].number='2'
    return r
  },undefined,v))
  assert.deepEqual(calls,['eda_inspect','eda_place'])
})

test('启动后外部修改库表与方案不能重定向写入，正确脚号乱序回报仍可接受',async()=>{
  const v=example(),{inputs,call}=fixture()
  await schematic('test',v.compiled.plan,provider,async(s,t,i)=>{
    const r=await call(s,t,i)
    if(s==='SHEET'){
      v.library.get('J2')!.lcsc='C3'
      v.compiled.plan.parts[1].ref='J9'
    }
    if(t==='eda_place')r.pins.reverse()
    return r
  },undefined,v)
  assert.equal(inputs[1].lcsc,'C2')
  assert.equal(inputs[1].designator,'J2')
})
