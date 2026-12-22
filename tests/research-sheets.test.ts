import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {planSheets,verifySheets,type SheetInput,type SheetPlan,type SheetReadback} from '../src/agents/research/sheets.ts'
import {routeKey} from '../src/lceda/schematic-sheet.ts'
import {planSchematicLayout} from '../src/lceda/schematic-plan.ts'

const a4={minX:0,minY:0,maxX:1170,maxY:825}
// Two sites per sheet after reserving the title block. BUS reaches three pages.
function fixture(count=5){
  const identity={manufacturer:'Demo',mpn:'HEADER',package:'P'}
  const pins=['A','B','C'].map((name,i)=>({name,number:String(i+1)}))
  const c:Candidate={id:'K1',identity,source:'system',query:'HEADER',purpose:'接口',pins:pins.map(p=>({
    number:p.number,label:p.name,role:'passive',policy:p.number==='3'?'must-open':'connect',evidenceIds:['e']}))}
  const parts=Array.from({length:count},(_,i)=>({ref:'J'+(i+1),spec:c.id,pins:{1:'BUS',2:i<2?'LOCAL':'X',3:'NC'}}))
  const result=compileProposal({parts},{candidates:[c],check:()=>({ok:true,value:true,warnings:[]})})
  assert.ok(result.ok)
  const library=new Map(parts.map(({ref})=>[ref,{...identity,lcsc:'C1',libraryUuid:'system',deviceUuid:'d',
    symbolUuid:'s',footprintUuid:'f',pads:pins.length,pins}]))
  const refs=parts.map(p=>p.ref)
  const modules=[{id:'A',refs:refs.slice(0,2)},{id:'B',refs:refs.slice(2,4)},{id:'C',refs:refs.slice(4)}]
  return {design:{compiled:result.value,library},modules,frame:{...a4,maxX:460,maxY:320}}
}

function planned(input:SheetInput){
  const result=planSheets(input)
  assert.ok(result.ok,JSON.stringify(result))
  return result.value
}

test('按模块分开时小电路也保留页边界，默认仍合页',()=>{
  const input={...fixture(),frame:a4}
  assert.equal(planned(input).pages.length,1)
  const plan=planned({...input,separate:true})
  assert.deepEqual(plan.pages.map(p=>p.modules.map(m=>m.id)),[['A'],['B'],['C']])
  assert.equal(plan.links.find(l=>l.name==='BUS')?.endpoints.length,5)
})

function read(input:SheetInput,plan:SheetPlan):SheetReadback[]{
  return structuredClone(plan.pages.map(({id,area,parts,nets,endpoints,unused})=>{
    const labels=nets.map(n=>n.name),box={minX:60,maxX:320,minY:140,maxY:270}
    const paths=labels.map((net,i)=>({net,line:[80,150+i*10,120,150+i*10]}))
    const expectedRoutes=paths.map(({net,line:[x,y,x2]})=>routeKey(net,[{x,y},{x:x2,y}]))
    const target={projectId:'project',schematicUuid:'sch',pageUuid:'uuid-'+id}
    return {id,...target,target,parts,nets,unused,endpoints,
      intent:{area,partCount:parts.length,expectedLabels:labels,expectedRoutes},
      snapshot:{frame:input.frame,partCount:parts.length,parts:box,wires:box,text:box,paths,labels,
        wireCount:paths.length,textCount:labels.length}}
  }))
}

test('拒绝未知位号、漏件、重复位号或模块、空模块、锁定脚位不一致及装不下的整模块',()=>{
  for(const fault of ['unknown','missing','ref','module','empty','pin','oversize','frame']){
    const f=fixture(),[a,b,c]=f.modules
    if(fault==='unknown')a.refs[0]='J9'
    if(fault==='missing')a.refs.pop()
    if(fault==='ref')b.refs.push('J1')
    if(fault==='module')b.id=a.id
    if(fault==='empty')f.modules.push({id:'D',refs:[]})
    if(fault==='pin')f.design.library.get('J1')!.pins[0].name='OTHER'
    if(fault==='oversize'){a.refs.push(...c.refs);f.modules.pop()}
    if(fault==='frame')f.frame.maxY=150
    assert(!planSheets(f).ok,fault)
  }
})

test('缺页、串页、页面号复用、错图、错位、换料、标题栏越界、网标和支线变化阻断验收',()=>{
  for(const fault of ['missing','extra','swap','id','uuid','uuidSwap','project','schematic','position','identity','title','label','wire']){
    const input=fixture(),plan=planned(input),rows=read(input,plan),[a,b]=rows
    if(fault==='missing')rows.pop()
    if(fault==='extra')rows.push(b)
    if(fault==='swap')[a.id,b.id]=[b.id,a.id]
    if(fault==='id')a.id=b.id
    if(fault==='uuid')a.pageUuid=b.pageUuid
    if(fault==='uuidSwap')[a.pageUuid,b.pageUuid]=[b.pageUuid,a.pageUuid]
    if(fault==='project')a.projectId='other'
    if(fault==='schematic')a.schematicUuid='other'
    if(fault==='position')a.parts[0].x++
    if(fault==='identity')a.parts[0].deviceUuid='other'
    if(fault==='title')a.snapshot.parts!.minY=119
    if(fault==='label')a.snapshot.labels=[]
    if(fault==='wire')a.snapshot.paths![0].line=[80,150,125,150]
    assert(!verifySheets(input,plan,rows,input.design.compiled.wiring.nets).ok,fault)
  }
})

test('本页单脚丢失、跨页改网、重复脚、额外悬空脚、伪造连接契约和非法模块拆分均不能被全局网表掩盖',()=>{
  for(const fault of ['single','name','duplicate','endpoint','nc','global','split','forged','link','local']){
    const input=fixture(),plan=planned(input),rows=read(input,plan),last=rows[2]
    const global=structuredClone(input.design.compiled.wiring.nets)
    if(fault==='single')last.nets.shift()
    if(fault==='name')last.nets[0].name='OTHER'
    if(fault==='duplicate')last.nets[0].pins.push('J5.1')
    if(fault==='endpoint')last.endpoints.pop()
    if(fault==='nc')last.nets[0].pins.push(last.unused.pop()!)
    if(fault==='global')global[0].pins.pop()
    if(fault==='split')plan.pages[2].modules.push({id:'A',refs:[plan.pages[0].modules[0].refs.pop()!]})
    if(fault==='link')plan.links[0].endpoints.pop()
    if(fault==='local')rows[0].endpoints.push({name:'LOCAL',pin:'J1.2'})
    if(fault==='forged'){
      global[0].name='FAKE'
      for(const p of [...plan.pages,...rows])p.nets[0].name='FAKE'
      plan.links[0].name='FAKE'
    }
    assert(!verifySheets(input,plan,rows,global).ok,fault)
  }
})

test('分页保留每个跨页端点及单脚网络，本地网络不重复声明，页序与输入顺序无关',()=>{
  const input=fixture(),plan=planned(input)
  assert.deepEqual(plan.pages.map(p=>p.modules.map(m=>m.id)),[['A'],['B'],['C']])
  assert.deepEqual(plan.pages[2].nets,[{name:'BUS',pins:['J5.1']},{name:'X',pins:['J5.2']}])
  assert.deepEqual(plan.pages[2].unused,['J5.3'])
  assert.deepEqual(plan.pages[2].endpoints,[{name:'BUS',pin:'J5.1'},{name:'X',pin:'J5.2'}])
  assert.deepEqual(plan.links.map(l=>[l.name,l.endpoints.length]),[['BUS',5],['X',3]])
  assert.deepEqual(plan.links[0].endpoints.at(-1),{page:'P3',pin:'J5.1'})
  for(const m of input.modules.reverse())m.refs.reverse()
  input.design.compiled.plan.parts.reverse()
  assert.deepEqual(planned(input),plan)
  const rows=read(input,plan).reverse()
  for(const p of rows){p.parts.reverse();p.endpoints.reverse();p.nets.reverse().forEach(n=>n.pins.reverse())}
  assert(verifySheets(input,plan,rows,input.design.compiled.wiring.nets.toReversed()).ok)
})

test('缺少实际脚表或实际脚号发生变化时拒绝，库与回读脚序不影响结果',()=>{
  const input=fixture(),plan=planned(input),rows=read(input,plan),global=input.design.compiled.wiring.nets
  const part=rows[2].parts[0]
  Reflect.deleteProperty(part,'pins')
  assert(!verifySheets(input,plan,rows,global).ok)
  part.pins=structuredClone(input.design.library.get(part.ref)!.pins).reverse()
  assert(verifySheets(input,plan,rows,global).ok)
  part.pins[0].number='9'
  assert(!verifySheets(input,plan,rows,global).ok)
})

test('末页两条单脚跨页网络可直接交给现有局部出线器生成可见网标',()=>{
  const page=planned(fixture()).pages[2],{x,y}=page.parts[0]
  const nets=page.nets.map(({name,pins},i)=>({name,pins:pins.map(ref=>({ref,geom:{pinId:ref,pinName:ref,
    pinNumber:ref.split('.')[1],x,y:y+i*30,side:'left',length:20}}))}))
  const result=planSchematicLayout(nets,nets.flatMap(n=>n.pins),[],[],page.area)
  assert.ok(result.ok)
  assert.deepEqual(result.layouts.map(l=>l.net).sort(),['BUS','X'])
  assert(result.layouts.every(l=>l.labelAt&&l.stub))
})

test('单页足够时复用原图框规则，A4 超过 20 件按完整模块换页',()=>{
  const input={...fixture(),frame:a4},plan=planned(input)
  assert.equal(plan.pages.length,1)
  assert.deepEqual(plan.links,[])
  assert.deepEqual(plan.pages[0].area,{minX:35,minY:120,maxX:1135,maxY:790})
  assert(verifySheets(input,plan,read(input,plan),input.design.compiled.wiring.nets).ok)
  const large={...fixture(21),frame:a4},split=planned(large)
  assert.equal(split.pages.length,2)
  assert.deepEqual(split.pages.flatMap(p=>p.modules.map(m=>m.id)).sort(),['A','B','C'])
  assert.equal(split.pages.flatMap(p=>p.parts).length,21)
})

test('局部增件保留冻结页，不允许复用过期、重复、拆散或内容已变的冻结页',()=>{
  const previous=planned(fixture()).pages[2],input=fixture(6)
  input.modules[2].refs.pop()
  input.modules.push({id:'D',refs:['J6']})
  const f={...input,frozen:[previous]},plan=planned(f)
  assert.equal(plan.pages.length,4)
  assert.deepEqual(plan.pages[2],previous)
  assert(verifySheets(f,plan,read(f,plan),input.design.compiled.wiring.nets).ok)
  assert(!planSheets({...f,frozen:[previous,previous]}).ok)
  assert(!planSheets({...fixture(6),frozen:[previous]}).ok)
  assert(!planSheets({...f,frame:a4}).ok)
  input.design.library.get('J5')!.deviceUuid='other'
  assert(!planSheets(f).ok)
})
