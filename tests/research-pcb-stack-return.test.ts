import assert from 'node:assert/strict'
import test from 'node:test'
import {normalizeStackPour,verifyStackReturn} from '../src/agents/research/pcb-stack-return.ts'
import {stackReturnFixture as fixture,box} from './research-pcb-stack-return-fixture.ts'

test('四层只认可相邻内层的实际铜，拒绝错网、异层、重复回执、缺铜和未核定层序',()=>{
  for(const edit of [{net:'GND'},{layer:1},{layer:16},{preserveSilos:true}]){
    const f=fixture();Object.assign(f.observed.pours[0],edit);assert(!f.run().ok)
  }
  for(const edit of [{layer:2},{parent:'o16'},{id:'p16'},{fills:[]}]){
    const f=fixture();Object.assign(f.observed.poured[0],edit);assert(!f.run().ok)
  }
  const f=fixture();f.input.placement.snapshot.layers.copperOrder=[1,16,15,2];assert(!f.run().ok)
  const g=fixture();g.input.supplyNets=['SIG','SUP'];assert(!g.run().ok)
})

test('内层不能跨断铜借用另一张地平面，信号投影两端及边缘都需有铜',()=>{
  for(const [i,x] of [[0,65],[0,145],[1,263],[1,350]]){
    const f=fixture(),path=f.observed.poured[i].fills[0].path
    path.push(box(x-4,212,x+4,203));assert(!f.run().ok)
    path.pop();f.observed.poured[1-i].fills[0].path.push(box(x-4,212,x+4,203))
    const r=f.run();assert(r.ok,JSON.stringify(r))
  }
})

test('信号孔反焊盘不能漏挖、侵入、扩大到漏证或用过细的热焊线穿越',()=>{
  for(const hole of [undefined,box(179.1,221,221,179),box(178,221,221,179)]){
    const f=fixture(),path=f.observed.poured[0].fills[0].path;path.pop();if(hole)path.push(hole)
    assert(!f.run().ok)
  }
  const f=fixture();f.observed.poured[0].fills.push({id:'spoke',fill:false,lineWidth:5.9,path:[[280,80,'L',296,80]]})
  assert(!f.run().ok)
})

test('补地孔、原地网通孔都要在两内层有足宽连接，孤岛、单面接触及错误层跨距须拒绝',()=>{
  for(const i of [0,1])for(const [x,y] of [[200,255],[350,100]]){
    const f=fixture();f.observed.poured[i].fills[0].path.push(box(x-21,y+21,x+21,y-21));assert(!f.run().ok)
  }
  for(const edit of [{type:1},{blind:'L1-L2'},{net:'GND'},{copperSpan:[1,2]},{y:281}]){
    const f=fixture();Object.assign(f.observed.stitches[0],edit);assert(!f.run().ok)
  }
  const f=fixture(),fills=f.observed.poured[1].fills
  fills[0].path.push(box(360,300,420,230));fills.push({id:'island',fill:true,lineWidth:0,path:[box(370,240,410,290)]})
  assert(!f.run().ok)
})

test('双内层连通、信号孔换参考地与实测回流距离以图元标识报告，不影响原始证据',()=>{
  const f=fixture(),before=structuredClone(f.observed),r=f.run();assert(r.ok,JSON.stringify(r))
  assert.equal(r.value.net,'RET');assert.equal(r.value.minNeckMil,6)
  assert.deepEqual(r.value.returns,[{via:'v',ground:'z',distanceMil:55}])
  assert.deepEqual(r.value.planes.map(p=>[p.layer,p.signals]),[[15,1],[16,1]])
  assert.deepEqual(f.observed,before)
})

test('传感器下两张内层都应禁铜，仅允许焊盘直出离开本体时从边界起算',()=>{
  const {input,observed,part,wire,run}=fixture(),sensor=part('S1',390,290,['A','B','C','D'])
  sensor.bbox={minX:350,minY:260,maxX:430,maxY:320}
  const {parts}=input.placement.snapshot
  parts.push(sensor);input.placement.thermal=[{sensor:'S1',source:'U1',distanceMm:2}]
  for(const [i,p] of sensor.pads.entries()){
    Object.assign(p,{w:19.685,h:11.811,x:390+(i<2?-27.56:27.56),y:290+(i===0||i===3?15.75:-15.75)})
    const x=i<2?290:490
    parts.push(part('J'+p.net,x,p.y,[p.net]));observed.lines.push(wire('l'+i,p.net,p.x,x,p.y,7))
  }
  for(const p of observed.poured){assert(!run().ok);p.fills[0].path.push(box(358,322,422,258))}
  const r=run();assert(r.ok,JSON.stringify(r));assert.equal(r.value.planes[0].signals,5)
  observed.poured[1].fills.push({id:'cross',fill:false,lineWidth:10,path:[[335,305,'L',364,305]]})
  assert(!run().ok)
})

function sdk(radius=29.1){
  const f=fixture(),{pours,poured}=f.observed
  for(const p of pours)p.lineWidth=.2
  for(const p of poured){
    p.id=p.parent
    const arc=[200+radius,200,'ARC',-180,200-radius,200,'ARC',-180,200+radius,200]
    Object.assign(p.fills[0],{lineWidth:8,path:[box(16,16,544,364),arc]})
  }
  return f
}

test('SDK 8 mil 描边须逐面核实矩形源边界和 4 mil 内缩，反焊盘端点按实测圆弧核对',()=>{
  const f=sdk();f.observed.pours[1].source=[12,12,'L',12,368,548,368,548,12,12,12];assert(f.run().ok)
  for(const i of [0,1]){
    const a=sdk();a.observed.pours[i].source[3]=547;assert(!a.run().ok)
    const b=sdk();b.observed.poured[i].fills[0].path[0]=box(16,16,543,364);assert(!b.run().ok)
    const c=sdk();c.observed.poured[i].fills[0].lineWidth=7.9;assert(!c.run().ok)
  }
  assert(!sdk(29.2).run().ok);assert(!sdk(28.9).run().ok)
})

test('热焊辐条须同时以足宽接入地孔与该面的实铜，仅点接触不合格',()=>{
  const f=sdk(),fills=f.observed.poured[0].fills
  fills[0].path.push(box(323,127,377,73));assert(!f.run().ok)
  const spoke=[350,100,'L',368,100]
  fills.push({id:'spoke',fill:false,lineWidth:10,path:[spoke]});assert(!f.run().ok)
  spoke[3]=378;const r=f.run();assert(r.ok,JSON.stringify(r));assert.equal(r.value.planes[0].strokes,1)
  spoke[0]=374;assert(!f.run().ok)
})

for(const flipped of [false,true])test('同一信号跨层后不重置绕行预算，按实体层及图元编号记录每次绕行'+(flipped?'（换面）':''),()=>{
  const {input,plan,observed}=fixture(),a=observed.poured[0].fills[0],b=observed.poured[1].fills[0]
  if(flipped){
    for(const part of input.placement.snapshot.parts.filter(p=>p.pads.some(pin=>pin.net==='SIG'))){
      part.layer=part.layer===1?2:1
      for(const pad of part.pads)pad.layer=part.layer
    }
    for(const line of observed.lines)if(line.net==='SIG')line.layer=line.layer===1?2:1
  }
  const check=(maxDetourMil:number)=>verifyStackReturn(plan,{...input,maxDetourMil},observed)
  const [first,second]=flipped?[b,a]:[a,b]
  first.path.push(box(110,218,130,182));assert(check(30).ok)
  second.path.push(box(250,218,270,182));const over=check(30)
  assert(!over.ok);assert.equal(over.issues[0].path,'/stack/return/projection/'+(flipped?'t':'b'))
  const r=check(80);assert(r.ok,JSON.stringify(r))
  assert.deepEqual(r.value.detours.map(d=>[d.layer,d.lines]),flipped?[[15,['b']],[16,['t']]]:[[15,['t']],[16,['b']]])
  const total=r.value.detours.reduce((n,d)=>n+d.extraMil,0);assert(total>30&&total<=80)
  first.path.pop();assert(check(30).ok)
})

test('只消除 SDK 浮点尾差，孔位偏移不能冒充端点',()=>{
  const f=fixture();f.observed.vias[0].x+=1e-13;assert(f.run().ok)
  f.observed.vias[0].x+=1e-8;assert(!f.run().ok)
})

function rawSdk(){
  const {plan,input,observed}=sdk(),fills=observed.poured[0].fills
  fills[0].path.push(box(323,127,377,73))
  fills.push({id:'thermal',lineWidth:10,fill:false,path:[[350,100,'L',378,100]]})
  const raw=structuredClone(observed)
  for(const c of raw.poured)for(const f of c.fills){
    f.lineWidth=f.fill?0:1
    f.path=f.path.map(path=>path.map((v,i)=>typeof v==='number'&&path[i-1]!=='ARC'?v/10:v))
  }
  return {plan,input,observed,raw,normalize:()=>normalizeStackPour(plan,input,raw)}
}

test('双内层 SDK 原始坐标按实填外框逐面标定，保留正负弧角、直连面和原始数据',()=>{
  const {plan,input,observed,raw,normalize}=rawSdk(),before=structuredClone(raw)
  const actual=normalize();assert.deepEqual(raw,before);assert.deepEqual(actual.pours,observed.pours)
  assert.deepEqual(actual.poured.map(p=>p.fills.map(f=>f.lineWidth)),[[8,10],[8]])
  assert.deepEqual(actual.poured[0].fills[1],observed.poured[0].fills[1])
  assert.deepEqual(actual.poured[1].fills[0].path[1].filter((_,i,path)=>path[i-1]==='ARC'),[-180,-180])
  const r=verifyStackReturn(plan,input,actual);assert(r.ok,JSON.stringify(r))
  assert.throws(()=>normalizeStackPour(plan,input,actual))
  const arc=raw.poured[1].fills[0].path[1]
  arc.splice(0,arc.length,17.09,20,'ARC',180,22.91,20,'ARC',180,17.09,20)
  raw.poured[1].fills[0].path[0]=box(1.6,36.4,54.4,1.6)
  assert.equal(normalize().poured[1].fills[0].path[1][3],180)
})

test('缺层、混用比例、弧角无效、热焊锚到表贴地盘及原始宽度错误均拒绝归一化',()=>{
  for(const edit of [
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured.pop(),
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].layer=1,
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].parent='other',
    (o:ReturnType<typeof rawSdk>['raw'])=>o.pours[1].lineWidth=.3,
    (o:ReturnType<typeof rawSdk>['raw'])=>o.pours[1].source[5]=549,
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].fills[0].lineWidth=8,
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[0].fills[1].lineWidth=10,
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[0].fills[1].path[0]=[41,10,'L',44,10],
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].fills[0].path[0]=box(16,16,544,364),
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].fills[0].path[0]=box(1.6,1.6,54.39,36.4),
    (o:ReturnType<typeof rawSdk>['raw'])=>o.poured[1].fills[0].path[1][3]=-360
  ]){
    const {raw,normalize}=rawSdk();edit(raw);const before=structuredClone(raw)
    assert.throws(normalize);assert.deepEqual(raw,before)
  }
})
