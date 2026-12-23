import assert from 'node:assert/strict'
import test from 'node:test'
import {planPair,verifyPair,type PairInput,type PairRule} from '../src/agents/research/pcb-pair-route.ts'
import type {Copper,Trace} from '../src/agents/research/pcb-route-check.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'

// Synthetic coupon. All dimensions belong solely to this fixture, including the gap and length budget.
function fixture(shift=0):PairInput{
  const part=(ref:string,x:number,y:number,layer:1|2,nets:string[]):PcbPart=>({ref,x,y,layer,id:ref,rotation:0,footprintUuid:'fp',
    bbox:{minX:x-5,minY:y-5,maxX:x+5,maxY:y+17},pads:nets.map((net,i)=>({net,id:ref+i,number:String(i+1),
      x,y:y+i*12,w:6,h:6,shape:'RECT',rotation:0,layer,plated:false,hole:null}))})
  const spec:PairRule={pcbUuid:'board',positive:{net:'DP',from:'U1.1',to:'J1.1'},negative:{net:'DM',from:'U1.2',to:'J1.2'},
    widthMil:5,gapMil:7,gapToleranceMil:0.1,maxSkewMil:1,maxUncoupledMil:12,layer:1,referenceNet:'GND',anchor:'U2.1'}
  return {snapshot:{projectId:'p',schematicUuid:'s',pcbUuid:'board',unit:'mil',layers:{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null},
    parts:[part('U1',10,20,1,['DP','DM']),part('J1',210,20+shift,1,['DP','DM']),part('U2',40,80,2,['GND'])]},
    rule:{fact:{source:'rule',value:spec},evidenceIds:['reviewed-pair']},index:new Map([['reviewed-pair','derived']]),
    plane:{pcbUuid:'board',layer:2,net:'GND',fill:{id:'plane',fill:true,lineWidth:0,path:[[0,0,'L',250,0,250,100,0,100,0,0]]}}}
}
const line=(net:string,y:number,x1=10,x2=210):Trace=>({net,x1,y1:y,x2,y2:y,layer:1,width:5})
const tracks=():Copper=>({lines:[line('DP',20),line('DM',32)],vias:[]})

function extraPad(f:PairInput,x:number,y:number,layer:1|2|12,net='AUX'){
  const part=structuredClone(f.snapshot.parts[2])
  Object.assign(part,{id:'X',ref:'X',x,y,layer:layer===12?1:layer,bbox:{minX:x-5,minY:y-5,maxX:x+5,maxY:y+5}})
  Object.assign(part.pads[0],{id:'X1',x,y,layer,net,w:4,h:4,plated:layer===12,hole:layer===12?2:null})
  f.snapshot.parts.push(part)
  return part.pads[0]
}

test('双轨按核准端点生成，按实际走向复核，允许编辑器切段、倒序和反向',()=>{
  const f=fixture(),plan=planPair(f);assert(plan.ok);assert.deepEqual(plan.value,tracks())
  const got=verifyPair(f,{lines:[line('DM',32,210,77),line('DP',20,56,10),line('DM',32,77,10),line('DP',20,210,56)],vias:[]})
  assert(got.ok);assert.deepEqual(got.value.lengthMil,[200,200]);assert.deepEqual(got.value.uncoupledMil,[0,0]);assert.equal(got.value.skewMil,0)
})

test('同层同步 45° 转折按法向间距，分别计未耦合段，不能只凭等长放行',()=>{
  const f=fixture(30),p=planPair(f);assert(p.ok);assert.equal(p.value.lines.length,6)
  const result=verifyPair(f,p.value);assert(result.ok)
  assert(result.value.skewMil<1e-7&&result.value.uncoupledMil.every(d=>d>9&&d<10))
  assert(f.rule.fact.source==='rule');f.rule.fact.value.maxUncoupledMil=9
  assert(!verifyPair(f,p.value).ok);assert(!planPair(f).ok)
})

test('共同量化两轨错距，按实际折线的法向铜距与切向交集核算长度',()=>{
  const f=fixture(30.1);f.gridMil=0.1
  assert(f.rule.fact.source==='rule');f.rule.fact.value.gapToleranceMil=0.025
  const p=planPair(f);assert(p.ok)
  const [a,b]=p.value.lines.filter(l=>l.y1!==l.y2)
  // Independent rounding would give 4.9 and miss the gap tolerance. The nearest relative offset is 5.
  assert(Math.abs(a.x1-b.x1-5)<1e-9)
  const length=200-30.1+30.1*Math.SQRT2,unpaired=5+7/Math.SQRT2
  const measured=verifyPair(f,p.value);assert(measured.ok)
  assert(measured.value.lengthMil.every(v=>Math.abs(v-length)<1e-9))
  assert(Math.abs(measured.value.coupledMil-(length-unpaired))<1e-9)
  assert(measured.value.uncoupledMil.every(v=>Math.abs(v-unpaired)<1e-9))
  assert(Math.abs(measured.value.gapMil[1]-(17/Math.SQRT2-5))<1e-9)
  f.rule.fact.value.gapToleranceMil=0.02
  assert(!planPair(f).ok);assert(!verifyPair(f,p.value).ok)
})

test('SDK 折点浮点噪声不改回执，真实离网、错距和斜线中途参考地缺口必须阻断',()=>{
  const f=fixture(30);f.gridMil=0.1
  const p=planPair(f);assert(p.ok)
  const [lead,diagonal,tail]=p.value.lines
  const original=diagonal.x1;diagonal.x1+=1e-13
  assert(verifyPair(f,p.value).ok);assert.notEqual(diagonal.x1,original)
  diagonal.x1=original
  for(const d of [0.001,0.2]){
    const moved=structuredClone(p.value),[a,b,c]=moved.lines
    a.x2+=d;b.x1+=d;b.x2+=d;c.x1+=d
    assert(!verifyPair(f,moved).ok,String(d))
  }
  assert.equal(lead.y1,lead.y2);assert.equal(tail.y1,tail.y2)
  f.plane.fill.path.push([107,39,'L',107,45,113,45,113,39,107,39])
  const gap=verifyPair(f,p.value);assert(!gap.ok&&gap.issues[0].path.endsWith('/plane'))
  assert(!planPair(f).ok)
})

test('极性接反、单边换层、过孔、支路、铜线重叠、缺段、错误线宽和重复焊盘均拦截',()=>{
  for(const fault of ['polarity','layer','via','branch','overlap','open','width','extra','reverse-polarity']){
    const f=fixture(),c=tracks(),end=f.snapshot.parts[1]
    if(fault==='polarity')[end.pads[0].net,end.pads[1].net]=['DM','DP']
    if(fault==='layer')c.lines[0].layer=2
    if(fault==='via')c.vias.push({net:'DP',x:80,y:20,hole:5,diameter:10})
    if(fault==='branch')c.lines.push({...line('DP',20,80,80),y2:40})
    if(fault==='overlap')c.lines.push(line('DP',20,55,110))
    if(fault==='open')c.lines[1].x2--
    if(fault==='width')c.lines[0].width=4
    if(fault==='extra')end.pads.push({...end.pads[0],number:'3'})
    if(fault==='reverse-polarity'){assert(f.rule.fact.source==='rule');[f.rule.fact.value.negative.from,f.rule.fact.value.positive.from]=['U1.1','U1.2']}
    assert(!verifyPair(f,c).ok,fault)
  }
})

test('一长一短、同长分离和过近按铜边核验，间距超差不能用增大长度预算掩盖',()=>{
  for(const shift of [2,-2,18]){
    const f=fixture(),c=tracks()
    for(const part of f.snapshot.parts.slice(0,2)){part.pads[1].y+=shift;part.bbox.maxY+=shift}
    c.lines[1]=line('DM',32+shift)
    assert(f.rule.fact.source==='rule');f.rule.fact.value.maxUncoupledMil=500
    assert(!verifyPair(f,c).ok)
  }
  const f=fixture(),c=tracks();f.snapshot.parts[1].pads[0].x-=2;c.lines[0].x2-=2
  const failed=verifyPair(f,c);assert(!failed.ok&&failed.issues[0].path.endsWith('/skew'))
})

test('跨参考面开槽、非地、孤岛、错误工程、缺失证据或未核准规则均不得生成',()=>{
  for(const fault of ['slot','gap-slot','net','layer','missing','foreign','anchor','unproven','unknown','assumed','nan']){
    const f=fixture();assert(f.rule.fact.source==='rule')
    if(fault==='slot')f.plane.fill.path.push([92,13,'L',92,28,115,28,115,13,92,13])
    if(fault==='gap-slot')f.plane.fill.path.push([92,24,'L',92,28,115,28,115,24,92,24])
    if(fault==='net')f.plane.net='VCC'
    if(fault==='layer')f.plane.layer=1
    if(fault==='missing')f.plane.fill.path=[]
    if(fault==='foreign')f.plane.pcbUuid='other'
    if(fault==='anchor')f.snapshot.parts[2].pads[0].net='VCC'
    if(fault==='unproven')f.index=new Map()
    if(fault==='unknown')f.rule={fact:{source:'unknown',value:null},evidenceIds:[]}
    if(fault==='assumed'){assert(f.rule.fact.source==='rule');f.rule.fact={...f.rule.fact,source:'assumption'}}
    if(fault==='nan'){assert(f.rule.fact.source==='rule');f.rule.fact.value.gapMil=NaN}
    assert(!verifyPair(f,tracks()).ok,fault);assert(!planPair(f).ok,fault)
  }
})

test('异网底面焊盘和镀通孔必须真实避开参考铜，独立开窗可放行',()=>{
  for(const layer of [2,12] as const){
    const f=fixture();extraPad(f,100,70,layer)
    assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
    f.plane.fill.path.push([93,63,'L',93,77,107,77,107,63,93,63])
    assert(planPair(f).ok)
  }
})

test('即使铜线没有接触，钻孔和第三方铜盘侵入差分间隙也不能算连续耦合',()=>{
  for(const layer of [12,1] as const){
    const f=fixture();extraPad(f,100,26,layer,layer===12?'GND':'')
    assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
    const clear=fixture();extraPad(clear,100,70,layer,'GND');assert(planPair(clear).ok)
  }
})

test('参考面实际有槽时，不可用未校准的描边填平',()=>{
  const f=fixture();f.plane.fill.lineWidth=8
  assert(planPair(f).ok)
  f.plane.fill.lineWidth=32
  f.plane.fill.path.push([92,24,'L',92,28,115,28,115,24,92,24])
  assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
})

test('接地镀孔本身的空心部分不可侵入参考面投影，铜环未压线也要检查',()=>{
  const f=fixture();extraPad(f,100,12,12,'GND')
  assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
})

test('异网跨封装焊盘压到端点铜边，即使未压到引线也属于短路',()=>{
  const f=fixture();extraPad(f,5.25,20,1)
  assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
})

test('端点原语身份冲突、缺失过孔清单或切段坐标非数字时不接受几何证据',()=>{
  const f=fixture();f.snapshot.parts[1].pads[0].id=f.snapshot.parts[0].pads[0].id
  assert(!verifyPair(f,tracks()).ok);assert(!planPair(f).ok)
  const c=tracks();Object.assign(c,{vias:{}});assert(!verifyPair(fixture(),c).ok)
  const a=line('DP',20,10,120),b=line('DP',20,120,210)
  Object.assign(a,{x2:'120'});Object.assign(b,{x1:'120'})
  assert(!verifyPair(fixture(),{lines:[a,b,tracks().lines[1]],vias:[]}).ok)
})

test('纵向底面双轨反向走线与正向读回等长，45° 转折区夹入铜盘也必须被识别',()=>{
  const f=fixture(30);assert(f.rule.fact.source==='rule')
  const r=f.rule.fact.value;r.layer=2;f.plane.layer=1
  f.plane.fill.path=[[0,0,'L',100,0,100,250,0,250,0,0]]
  for(const p of f.snapshot.parts){
    const {minX,minY,maxX,maxY}=p.bbox
    p.bbox={minX:minY,minY:minX,maxX:maxY,maxY:maxX}
    for(const a of [p,...p.pads])Object.assign(a,{layer:3-a.layer,x:a.y,y:a.x})
  }
  for(const lane of [r.positive,r.negative])[lane.from,lane.to]=[lane.to,lane.from]
  const planned=planPair(f);assert(planned.ok)
  const read=verifyPair(f,planned.value);assert(read.ok)
  assert(read.value.lengthMil.every(d=>Math.abs(d-170-30*Math.SQRT2)<1e-7))
  extraPad(f,41,110,2);assert(!verifyPair(f,planned.value).ok);assert(!planPair(f).ok)
})
