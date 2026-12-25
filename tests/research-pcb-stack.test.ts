import assert from 'node:assert/strict'
import {test} from 'node:test'
import {planStack,verifyStack,verifyStackOrder,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {stackPlaneTopology} from '../src/agents/research/pcb-stack-power.ts'

const rules:StackInput['rules']={signalMil:7,powerMil:10,groundMil:10,clearanceMil:6,edgeMil:12,
  viaHoleMil:10,viaDiameterMil:20,stepMil:5,via:'through',finish:'ENIG'}
const profiles=[
  {profile:'JLC04161H-7628',refs:[2,0,0,3],mm:[0.2104,1.065,0.2104],dk:[4.4,4.6,4.4],finished:1.59},
  {profile:'JLC06161H-3313',refs:[2,0,2,5,0,5],mm:[0.0994,0.55,0.1088,0.55,0.0994],dk:[4.1,4.6,4.16,4.6,4.1],finished:1.54},
  {profile:'JLC08161H-7628',refs:[2,0,2,0,0,7,0,7],mm:[0.2104,0.2,0.2028,0.2,0.2028,0.2,0.2104],dk:[4.4,4.6,4.4,4.6,4.4,4.6,4.4],finished:1.59},
] as const
function request(index=0):StackInput{
  const {profile,refs}=profiles[index]
  return {profile,rules:{...rules},ground:'0V',roles:refs.map(reference=>reference?{kind:'signal',reference}:{kind:'ground'})}
}

test('不允许由名义板厚或模型常数推断叠层，不接受未核实的新编号或额外参数',()=>{
  const input=request()
  for(const extra of [{profile:'1.6mm'},{profile:'JLC04161H'},{profile:'constructor'},{profile:'JLC08161H-7628'},
    {profile:null},{profile:['JLC04161H-7628']},{ground:' '},{dk:4.5},{roles:null},{thickness:1.6}])
    assert.equal(planStack({...input,...extra} as StackInput).ok,false)
})

test('参考面必须相邻且接地，禁止跨面借用、非地参考、缺省或伪造层号',()=>{
  for(const replacement of [{kind:'signal',reference:3},{kind:'signal',reference:0},{kind:'signal'},
    {kind:'signal',reference:'2'},{kind:'ground'},{kind:'signal',reference:2,layerId:99}]){
    const input=request()
    input.roles[0]=replacement as StackInput['roles'][number]
    assert.equal(planStack(input).ok,false)
  }
  for(const net of ['0V','3V3']){
    const input=request()
    input.roles[1]={kind:'power',net}
    assert.equal(planStack(input).ok,false)
  }
})

test('多层线宽、统一间距、锣板边、孔径和径差都按 mm 核验，防止把直径差当单边环宽',()=>{
  for(const extra of [{via:'blind'},{stepMil:0},{signalMil:3.5},{powerMil:NaN},{groundMil:3},
    {clearanceMil:3.8},{edgeMil:7.8},{viaHoleMil:5.9},{viaHoleMil:8,viaDiameterMil:11.9},
    {viaDiameterMil:Infinity},{viaHoleMil:20},{finish:'HASL'},{innerOz:2}]){
    const input=request(1)
    Object.assign(input.rules,extra)
    assert.equal(planStack(input).ok,false,JSON.stringify(extra))
  }
  const input=request()
  input.rules.viaHoleMil=0.15/0.0254
  input.rules.viaDiameterMil=0.25/0.0254
  const result=planStack(input)
  assert(result.ok)
  assert.equal(result.value.viaRingMm,0.05)
  assert(result.warnings.some(w=>w.code==='VIA_MARGIN'))
})

test('通用间距同时覆盖异网贴片焊盘和过孔孔壁，六层默认填孔工艺需复核适用孔径',()=>{
  for(const extra of [{clearanceMil:5.9},{viaHoleMil:20,viaDiameterMil:25}]){
    const input=request(1)
    Object.assign(input.rules,extra)
    assert(!planStack(input).ok)
  }
  const six=request(1)
  six.rules.viaDiameterMil=24
  const result=planStack(six)
  assert(result.ok&&result.warnings.some(w=>w.code==='VIA_FINISH'))
  assert.equal(result.value.limits.viaToViaHoleMm,0.2)
  assert.equal(result.value.limits.padToPadHoleMm,0.45)
})

test('八层可按需分配电源面，信号层仍有指定的相邻地参考，返回值修改不污染下一次判定',()=>{
  const eight=request(2)
  eight.roles[3]={kind:'power',net:'3V3'}
  const a=planStack(eight)
  assert(a.ok)
  assert.equal(a.value.copper[3].net,'3V3')
  assert.equal(a.value.copper[2].referenceId,15)
  a.value.limits.viaRingMm=0
  a.value.dielectrics[2].mm=0
  a.value.sources[0].sha256=''
  const b=planStack(eight)
  assert(b.ok&&b.value.limits.viaRingMm===0.05&&b.value.dielectrics[2].mm===0.2028&&b.value.sources[0].sha256)
})

for(const [i,spec] of profiles.entries())test(`${spec.profile} 使用指定压合后的介质和铜，订货厚度与铜加介质总厚分别保留`,()=>{
  const result=planStack(request(i))
  assert(result.ok)
  const p=result.value
  assert.equal(p.verification,'factory')
  assert.equal(p.order.thicknessMm,1.6)
  assert.equal(p.order.finishedMm,spec.finished)
  assert.deepEqual(p.dielectrics.map(d=>d.mm),spec.mm)
  assert.deepEqual(p.dielectrics.map(d=>d.dk),spec.dk)
  assert.deepEqual(p.copper.map(c=>c.mm),[0.035,...Array(spec.refs.length-2).fill(0.0152),0.035])
  assert.deepEqual(p.copper.map(c=>c.layerId),[1,...Array.from({length:spec.refs.length-2},(_,j)=>15+j),2])
  assert.equal(p.copper[0].referenceId,15)
  assert.equal(p.copper[1].net,'0V')
  assert.notEqual(p.laminateMm,p.order.finishedMm)
  assert.equal(p.limits.pthRingMm,0.15)
  assert.equal(p.limits.innerPthToCopperMm,0.3)
  assert.equal(p.limits.viaToCopperMm,0.2)
  assert.equal(p.sources.length,4)
  for(const src of p.sources)assert.match(src.sha256,/^[0-9a-f]{64}$/)
})

function sample(index=0,unit='mil'){
  const {refs,mm,dk}=profiles[index],scale=unit==='mil'?1/0.0254:1
  const ids=[1,...Array.from({length:refs.length-2},(_,i)=>15+i),2]
  const layers=ids.map(id=>({id,layerStatus:2,type:'SIGNAL'})).reverse()
  const rows=ids.flatMap((layerId,i)=>{
    const row={kind:'copper',layerId,zIndex:1000+2*i,layerType:i===0?'TOP':i===mm.length?'BOTTOM':'SIGNAL',
      material:'',thickness:(layerId<=2?0.035:0.0152)*scale,permittivity:0}
    const material=dk[i]===4.6?'Core':dk[i]===4.4?'PP 7628':dk[i]===4.1?'PP 3313':'PP 2116'
    return i===mm.length?[row]:[row,{kind:'dielectric',layerId:361+i,zIndex:1001+2*i,layerType:'SUBSTRATE',
      material,thickness:mm[i]*scale,permittivity:dk[i]}]
  })
  rows.push({kind:'other',layerId:6,zIndex:10000,layerType:'BOT_SOLDER_MASK',material:'',thickness:0.01*scale,permittivity:3.3})
  return {count:ids.length,layers,stackup:{unit,layers:rows,totalThickness:rows.reduce((s,l)=>s+l.thickness,0)}}
}

test('实机旧试片铜序正确仍须拦截错误介质、铜厚、重复 zIndex 和材料常数',()=>{
  const raw=sample(),rows=raw.stackup.layers
  Object.assign(rows[1],{material:'FR4',thickness:59.449,permittivity:4.5,zIndex:rows[2].zIndex})
  rows[2].thickness=1.37795
  raw.stackup.totalThickness=rows.reduce((s,l)=>s+l.thickness,0)
  const order=verifyStackOrder(request(),raw)
  assert(order.ok&&order.value.verification==='copper')
  const check=verifyStack(request(),raw)
  assert(!check.ok)
  for(const code of ['STACK_SEQUENCE','STACK_MATERIAL','STACK_THICKNESS','STACK_DK'])
    assert(check.issues.some(issue=>issue.code===code&&issue.evidenceIds.length),code)
})

test('板厚公差不能抵消局部铜厚、材料型号、Dk 或总厚不符，缺失证据不能补默认',()=>{
  const changes:((r:ReturnType<typeof sample>)=>void)[]=[r=>{r.stackup.unit='um'},r=>{r.stackup.totalThickness+=0.05},
    r=>{r.stackup.layers[1].material='PP'},r=>{r.stackup.layers[1].permittivity=NaN},r=>{r.stackup.layers[1].permittivity=4.5},
    r=>{r.stackup.layers[2].thickness+=0.001;r.stackup.layers[4].thickness-=0.001},r=>{r.stackup.layers[3].kind='other'},
    r=>{r.stackup.layers[3].layerId=361},r=>{r.stackup.layers[0].thickness=0},r=>{r.stackup.layers.pop()},
    r=>{r.stackup.layers.at(-1)!.layerType='TOP'},r=>{r.stackup.layers.at(-1)!.layerId=15}]
  for(const change of changes){
    const raw=sample(0,'mm')
    change(raw)
    assert.equal(verifyStack(request(),raw).ok,false,String(change))
  }
})

test('层序必须三项一致，拒绝缺项、内层互换、负片和平面伪装',()=>{
  const {count,layers,stackup}=sample()
  for(const raw of [{layers,stackup},{count,layers},{count,stackup},{count:6,layers,stackup}])
    assert.equal(verifyStackOrder(request(),raw).ok,false)
  const swapped=sample()
  swapped.stackup.layers[2].layerId=16
  swapped.stackup.layers[4].layerId=15
  assert(!verifyStackOrder(request(),swapped).ok)
  const plane=sample()
  plane.layers[1].type='PLANE'
  assert(!verifyStackOrder(request(),plane).ok)
  plane.layers[1].type='SIGNAL'
  plane.stackup.layers[2].layerType='PLANE'
  assert(!verifyStackOrder(request(),plane).ok)
})

test('层表拒绝错误类型、停用层重号和非整序号，物理层不能以错误类型复用铜层 ID',()=>{
  for(const extra of [{id:'15',type:'SIGNAL',layerStatus:0},{id:17,type:'SIGNAL',layerStatus:0}]){
    const raw=sample()
    const layers=[...raw.layers,{id:17,type:'SIGNAL',layerStatus:0},extra]
    assert(!verifyStackOrder(request(),{...raw,layers}).ok)
  }
  const raw=sample()
  raw.stackup.layers[2].zIndex+=0.25
  assert(!verifyStackOrder(request(),raw).ok)
  raw.stackup.layers[2].zIndex-=0.25
  raw.stackup.layers[1].layerId=15
  assert(!verifyStackOrder(request(),raw).ok)
  delete raw.stackup.layers[1]
  assert(!verifyStack(request(),raw).ok)
})

test('同侧工艺层的位置与实际工艺次序一致，介质层序不能是小数',()=>{
  const raw=sample(),rows=raw.stackup.layers
  rows[1].zIndex+=0.5
  assert(!verifyStack(request(),raw).ok)
  rows[1].zIndex-=0.5
  rows.push({...rows.at(-1)!,layerId:4,layerType:'BOT_SILK',zIndex:10001,thickness:0},
    {...rows.at(-1)!,layerId:8,layerType:'BOT_PASTE_MASK',zIndex:10002,thickness:0})
  assert(!verifyStack(request(),raw).ok)
})

test('介质与外部工艺层不能占用其他图层的编号，介质身份须与物理层位一致',()=>{
  for(const [index,id] of [[1,17],[1,0],[7,8],[7,17],[7,5]]){
    const raw=sample()
    raw.stackup.layers[index].layerId=id
    assert(!verifyStack(request(),raw).ok,`row ${index} id ${id}`)
  }
  const raw=sample(),rows=raw.stackup.layers
  ;[rows[1].layerId,rows[3].layerId]=[rows[3].layerId,rows[1].layerId]
  assert(!verifyStack(request(),raw).ok)
})

test('八层底面物理参考 7 映射到 SDK 20，错号、异网电源与缺地面均被拒绝',()=>{
  const input=request(2)
  input.roles[7]={kind:'signal',reference:20}
  const bad=planStack(input)
  assert(!bad.ok)
  assert.deepEqual(bad.issues.map(i=>[i.code,i.path]),[['STACK_REFERENCE','/roles/7']])
  input.roles[7]={kind:'signal',reference:7}
  for(const i of [2,5])input.roles[i]={kind:'power',net:'VCC'}
  for(const i of [3,5]){
    const changed=structuredClone(input)
    changed.roles[i]={kind:'power',net:'VDD'}
    const result=planStack(changed)
    assert(result.ok)
    assert.throws(()=>stackPlaneTopology(result.value))
  }
  const verified=verifyStack(input,sample(2,'mm'))
  assert(verified.ok)
  assert.deepEqual(verified.value.copper.map(c=>[c.position,c.layerId,c.referenceId]),
    [[1,1,15],[2,15,null],[3,16,null],[4,17,null],[5,18,null],[6,19,null],[7,20,null],[8,2,20]])
  assert.deepEqual(stackPlaneTopology(verified.value).inner.map(p=>p.net),['0V','VCC','0V','0V','VCC','0V'])
})

test('八层重算总厚后仍拒绝漏介质、内层互换及误用四层芯板厚度',()=>{
  const input=request(2)
  for(const i of [2,5])input.roles[i]={kind:'power',net:'VCC'}
  for(const fault of ['missing','swapped','thickness']){
    const raw=sample(2,'mm'),rows=raw.stackup.layers
    if(fault==='missing')rows.splice(7,1)
    if(fault==='swapped')[rows[4].layerId,rows[6].layerId]=[rows[6].layerId,rows[4].layerId]
    if(fault==='thickness')rows[3].thickness=profiles[0].mm[1]
    raw.stackup.totalThickness=rows.reduce((sum,row)=>sum+row.thickness,0)
    const checked=verifyStack(input,raw)
    assert(!checked.ok,fault)
    const expected=fault==='missing'?['STACK_SEQUENCE','/stackup/layers/7']:
      fault==='swapped'?['STACK_COPPER','/stackup/layers']:['STACK_THICKNESS','/stackup/layers/3/thickness']
    assert(checked.issues.some(i=>i.code===expected[0]&&i.path===expected[1]),JSON.stringify(checked))
    assert(!checked.issues.some(i=>i.code==='STACK_TOTAL'))
  }
})

test('模拟读回按物理序逐层核验 mm 和 mil，不把阻焊计入铜和介质',()=>{
  for(const i of [0,1,2])for(const unit of ['mil','mm']){
    const raw=sample(i,unit)
    const checked=verifyStack(request(i),raw)
    assert(checked.ok)
    assert.equal(checked.value.verification,'electrical')
    assert(Math.abs(checked.value.laminateMm+0.01-raw.stackup.totalThickness*(unit==='mil'?0.0254:1))<1e-8)
  }
})
