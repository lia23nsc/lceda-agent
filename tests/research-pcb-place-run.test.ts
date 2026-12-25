import assert from 'node:assert/strict'
import test from 'node:test'
import {pcbFixture as fixture} from './research-pcb-fixture.ts'
import {moveComponents,placedAttributes,placePcb,type Observed} from '../src/agents/research/pcb-place-run.ts'

test('四页布局在保存前后、重开后均重新读图，重开只读且拒绝末页换件',async()=>{
  const f=await fixture(undefined,true),n=f.target.plan.pages.length
  assert.equal(n,4)
  const reads=n*2+1
  const saved=await f.run()
  assert(saved.ok,JSON.stringify(saved))
  assert.deepEqual(f.writes(),['frame','move:C1','move:J1','move:J2','move:U1','save'])
  // Each source check is paired with one PCB operation: probe, outline, move, save, read back.
  const placeCalls=5*(reads+1)
  assert.equal(f.stats.calls,placeCalls)
  assert.equal(f.stats.erc,5*n)
  assert.equal(f.stats.exports,10)
  f.events.length=0
  f.state.active='a'
  assert.deepEqual(await f.check(saved.value),saved)
  assert.equal(f.stats.calls-placeCalls,reads+1)
  assert.equal(f.stats.erc,6*n)
  assert.equal(f.stats.exports,12)
  f.schematic.at(-1)!.uniqueId='replacement'
  assert(!(await f.check(saved.value)).ok)
  assert.deepEqual(f.writes(),[])
})

test('仅翻面也要发出移动，逐件识别写前换面和静默失败，不改第二件',async()=>{
  for(const fault of ['stale','silent','wrong','ok']){
    const f=await fixture(),{components,eda}=f
    const moves=components.slice(0,2).map(({primitiveId:id,designator:ref,x,y,rotation})=>({id,ref,x,y,rotation,layer:2 as const}))
    const before=moves.map(m=>({...m,layer:1 as const})),writes:string[]=[]
    eda.pcb_PrimitiveComponent.modify=(id,m)=>{
      writes.push(id)
      const c=components.find(p=>p.primitiveId===id)!
      if(fault!=='silent')Object.assign(c,m)
      if(fault==='wrong')c.layer=1
      return c
    }
    if(fault==='stale')components[0].layer=2
    const run=()=>f.read(`const field=(o,k)=>o[k[0].toLowerCase()+k.slice(1)],pose=c=>c,check=async()=>{};${moveComponents(before,moves)}`)
    if(fault==='ok'){
      await run();assert(components.slice(0,2).every(c=>c.layer===2));assert.equal(writes.length,2)
    }else{
      await assert.rejects(run);assert.equal(writes.length,fault==='stale'?0:1)
    }
  }
})

test('只有翻面器件自身的已核实丝印属性按层 3 到 4 转换，保留标识、归属和内容',()=>{
  const attrs=['Designator','Device','Footprint'].map((key,i)=>({id:String(i),parent:'e1',key,layer:3,ref:i?null:'R1'}))
  const fixed={...attrs[0],id:'3',parent:'e2',ref:'R2'},before=[...attrs,fixed]
  const moves=[{id:'e1',ref:'R1',x:1,y:1,rotation:0,layer:2 as const}]
  const expected=[...attrs.map(a=>({...a,layer:4})),fixed]
  assert.deepEqual(placedAttributes(before,moves),expected)
  assert.deepEqual(placedAttributes(before,[]),before)
  assert.throws(()=>placedAttributes([{...attrs[0],layer:5}],moves))
  assert.throws(()=>placedAttributes([{...attrs[0],key:'unverified'}],moves))
})

test('无网络板框的 null 只在板框上归一化，实际网络与缺失值均阻止移动',async()=>{
  for(const net of [null,'GND',undefined]){
    const f=await fixture(),poly=f.eda.pcb_PrimitivePolyline,create=poly.create
    poly.create=(...args)=>Object.assign(create(...args),{net})
    const result=await f.run()
    assert.equal(result.ok,net===null)
    if(!result.ok)assert.deepEqual(f.writes(),['frame'])
  }
})

test('只从可信的建框回执接续一次，板框、原始布局或器件有变化时拒绝写入',async()=>{
  for(const fault of ['id','path','attributes','pose','project','missing','receipt','prior','none']){
    const f=await fixture()
    let outline!: {id:string,data:Observed}
    const record=(name:string,data:unknown)=>{if(name==='pcb-outline'){outline=data as typeof outline;throw Error('stop')}}
    assert(!(await placePcb(f.target,f.request,{read:f.read,record})).ok)
    assert.deepEqual(f.writes(),['frame'])
    if(fault==='id')f.lines[0].primitiveId='other'
    if(fault==='path')f.lines[0].polygon.getSource()[1]=200
    if(fault==='attributes')f.attrs.pop()
    if(fault==='pose')f.components[0].x++
    if(fault==='project')f.state.project='other'
    if(fault==='missing')f.lines.pop()
    if(fault==='receipt')outline.id='other'
    if(fault==='prior')outline.data.raw.pads[0].x++
    Object.assign(outline.data.outlines[0],{net:null})
    const resume=()=>placePcb(f.target,f.request,{read:f.read,record:()=>{}},outline)
    assert.equal((await resume()).ok,fault==='none',fault)
    assert(!(await resume()).ok)
    assert.deepEqual(f.writes(),fault==='none'?['frame','move:C1','move:J1','move:U1','save']:['frame'],fault)
  }
})

test('原理图、工程、封装、锁定状态、实际焊盘、板框或写前证据漂移时不写入',async()=>{
  for(const fault of ['erc','wrong','project','layers','via','outline','uid','net','geometry','locked','orphan','label','log','race','race-erc']){
    const f=await fixture();f.state.fault=fault
    if(fault==='wrong')f.state.pcb='other'
    if(fault==='project')f.state.project='other'
    if(fault==='layers')f.state.count=4
    if(fault==='via')f.extras.push({})
    if(fault==='outline')f.lines.push({primitiveId:'old',layer:11,net:'',lineWidth:10,polygon:{getSource:()=>[]}})
    if(fault==='uid')f.components[0].uniqueId='other'
    if(fault==='net')f.pads[0].net='bad'
    if(fault==='geometry')f.pads[0].y++
    if(fault==='locked')f.components[0].primitiveLock=true
    if(fault==='orphan')f.attrs[0].parentPrimitiveId='ghost'
    if(fault==='label')f.attrs[0].value='J1'
    const r=await f.run();assert(!r.ok,fault);assert.deepEqual(f.writes(),[],fault);assert.doesNotMatch(JSON.stringify(r),/private/)
  }
})

test('板框回执后或保存前原理图检查结果发生变化，下一阶段不写入',async()=>{
  for(const stage of ['pcb-outline','intent-pcb-save']){
    const f=await fixture();f.state.fault='race-erc-'+stage
    assert(!(await f.run()).ok,stage)
    assert.deepEqual(f.writes(),stage==='pcb-outline'?['frame']:['frame','move:C1','move:J1','move:U1'],stage)
  }
})

test('板框无效、静默失败、换页、焊盘漂移或缺图元，不保存也不重放中断操作',async()=>{
  for(const fault of ['outline','unknown','silent','switch','drift','attribute','race-save']){
    const f=await fixture();f.state.fault=fault
    const r=await f.run();assert(!r.ok,fault);assert.doesNotMatch(JSON.stringify(r),/private/)
    const writes=f.writes();assert.equal(writes[0],'frame',fault);assert(!writes.includes('save'),fault)
    if(fault==='outline')assert.equal(writes.length,1)
    if(['unknown','silent','switch'].includes(fault))assert.equal(writes.length,2)
    f.state.fault='';assert(!(await f.run()).ok);assert.deepEqual(f.writes(),writes)
  }
})

test('保存失败或保存时焊盘、工程、板框、图元变化均不能交付',async()=>{
  for(const fault of ['unsaved','save-switch','failed','extra','drop']){
    const f=await fixture();f.state.fault=fault
    assert(!(await f.run()).ok,fault);assert.equal(f.writes().filter(e=>e==='save').length,1,fault)
  }
})

test('重开原图逐脚、实际焊盘和唯一板框身份复核，只读阶段不写不清理',async()=>{
  for(const fault of ['uid','rotated','net','size','footprint','path','width','wrong-layer','outline-id','extra','attribute','label','saved']){
    const f=await fixture(),r=await f.run();assert(r.ok,JSON.stringify(r));f.events.length=0
    if(fault==='uid')f.components[0].uniqueId=f.schematic[0].uniqueId='changed'
    if(fault==='rotated')f.pads[0].rotation+=90
    if(fault==='net')f.pads[1].net='VCC'
    if(fault==='size')f.pads[0].pad[1]=11
    if(fault==='footprint')f.components[0].footprint.uuid='other'
    if(fault==='path')f.lines[0].polygon.getSource()[3]=900
    if(fault==='width')f.lines[0].lineWidth=5
    if(fault==='wrong-layer')f.lines[0].layer=1
    if(fault==='outline-id')f.lines[0].primitiveId='other'
    if(fault==='extra')f.extras.push({})
    if(fault==='attribute')f.attrs.pop()
    if(fault==='label')f.attrs[0].value='J1'
    if(fault==='saved')r.value.placement.snapshot.parts[0].x++
    assert(!(await f.check(r.value)).ok,fault);assert.deepEqual(f.events,[])
  }
})

test('重开的等价正交角与微小原点取整可核对，超差、改焊盘或改回执仍拒绝',async()=>{
  for(const fault of ['angle','origin','bbox','pad','report','valid']){
    const f=await fixture(),saved=await f.run();assert(saved.ok)
    const c=f.components.find(c=>c.rotation%180!==0)!
    c.rotation-=360+1e-13
    c.x+=3e-7
    const bbox=f.eda.pcb_Primitive.getPrimitivesBBox
    f.eda.pcb_Primitive.getPrimitivesBBox=ids=>{
      const b=bbox(ids);b.minX+=fault==='bbox'?2e-6:3e-7;return b
    }
    if(fault==='angle')c.rotation+=0.00001
    if(fault==='origin')c.x+=2e-6
    if(fault==='pad')f.pads[0].x+=1e-7
    if(fault==='report')saved.value.placement.checks.pop()
    f.events.length=0
    const result=await f.check(saved.value)
    assert.equal(result.ok,fault==='valid',fault)
    if(result.ok)assert.equal(result.value.placement.snapshot.parts.find(p=>p.ref===c.designator)!.x,c.x)
    assert.deepEqual(f.writes(),[])
  }
})

test('核准的双层空走线 PCB 仅绘制一次，左侧排针按实际焊盘转向，读回保留后续走线依据',async()=>{
  const f=await fixture(),r=await f.run();assert(r.ok,JSON.stringify(r))
  assert.deepEqual(f.writes(),['frame','move:C1','move:J1','move:U1','save'])
  assert(f.events.indexOf('intent-pcb-place')<f.events.indexOf('frame')&&f.events.includes('intent-pcb-place'))
  assert(f.events.indexOf('intent-pcb-save')<f.events.indexOf('save')&&f.events.includes('intent-pcb-save'))
  const header=r.value.placement.snapshot.parts.find(p=>p.ref==='J1')!
  assert(header.pads[0].y>header.pads[1].y&&header.pads[0].x===header.pads[1].x)
  assert.equal(r.value.outline.id,'outline');assert.equal(r.value.placement.checks.length,2)
  f.events.length=0;f.state.active='a';f.pads.reverse();f.components.reverse();f.attrs.reverse()
  assert.deepEqual(await f.check(r.value),r);assert(!(await f.run()).ok);assert.deepEqual(f.writes(),[])
})
