import assert from 'node:assert/strict'
import test from 'node:test'
import {planGround,verifyGround,type PourObservation} from '../src/agents/research/pcb-pour.ts'
import {normalizePour,pourGround} from '../src/agents/research/pcb-pour-run.ts'
import {verifyRoutes} from '../src/agents/research/pcb-route.ts'
import type {RoutedBoard} from '../src/agents/research/pcb-route-run.ts'
import {readContour} from '../src/agents/research/pcb-pour-geometry.ts'
import {pourFixture,rect} from './research-pcb-pour-fixture.ts'

test('实测回执按创建 ID 和边界核对，保留原始单位，按地盘标定两面实填和热焊线',async()=>{
  const f=await pourFixture(undefined,true),logs=new Map<string,unknown>()
  const r=await pourGround(f.target,f.board,f.policy,{read:f.read,record:(n,data)=>logs.set(n,data)})
  assert(r.ok,JSON.stringify(r));assert.deepEqual(await f.reopen(r.value),r)
  const raw=(logs.get('pcb-poured') as {data:{observation:PourObservation}}).data.observation
  assert.equal(raw.poured[0].fills[1].lineWidth,1);assert.equal(raw.poured[0].fills[1].path[0][0],12.5)
  const {observation:o}=r.value.ground
  assert.equal(o.pours[0].lineWidth,0.2);assert.equal(o.poured[0].fills[1].lineWidth,10)
  assert.deepEqual(o.poured[0].fills[1].path,[[125,-325,'L',90,-325]])
  raw.poured[0].fills[0].path[1]=[10,-20,'ARC',-45,12,-18,'L',15,-19,'ARC',35,17,-20]
  assert.deepEqual(normalizePour(raw,f.board).poured[0].fills[0].path[1],[100,-200,'ARC',-45,120,-180,'L',150,-190,'ARC',35,170,-200])
  raw.poured[0].fills[1].path[0][0]=11
  assert.throws(()=>normalizePour(raw,f.board),'一面不能匹配真实地焊盘')
  raw.poured[0].fills[1].path[0][0]=12.5
  raw.poured[1].fills[1].path=[[19.5,-23.9,'L',18,-23.9]]
  assert.throws(()=>normalizePour(raw,f.board),'顶层贴片地盘不能标定底层热焊线')
  for(const edit of [{id:o.pours[1].id},{parent:o.pours[1].id},{layer:2}]){
    const bad=structuredClone(o);Object.assign(bad.poured[0],edit);assert(!verifyGround(f.board,f.policy,bad).ok)
  }
  f.poured[0].pourFills[1].lineWidth=1.1;assert(!(await f.reopen(r.value)).ok)
})

test('仅在双面原始形态、边界内缩和热焊线宽都与实测一致时恢复 Gerber 的 8 mil 描边',async()=>{
  const f=await pourFixture(undefined,true),logs=new Map<string,unknown>()
  const r=await pourGround(f.target,f.board,f.policy,{read:f.read,record:(n,data)=>logs.set(n,data)})
  assert(r.ok,JSON.stringify(r))
  const raw=(logs.get('pcb-poured') as {data:{observation:PourObservation}}).data.observation
  assert.deepEqual(raw.poured.map(p=>p.fills[0].lineWidth),[0,0])
  const o=r.value.ground.observation
  assert.deepEqual(o.poured.map(p=>p.fills[0].lineWidth),[8,8])
  for(const fault of ['inset','width','thermal','face','duplicate']){
    const bad=structuredClone(raw),p=bad.poured[1]
    if(fault==='inset')p.fills[0].path[0]=rect(1.6,-38.4,33.39,-1.6)
    if(fault==='width')p.fills[0].lineWidth=0.8
    if(fault==='thermal')p.fills[1].lineWidth=0.9
    if(fault==='face')bad.poured.pop()
    if(fault==='duplicate')p.layer=1
    assert.throws(()=>normalizePour(bad,f.board),fault)
  }
  o.poured[0].fills[0].lineWidth=0
  assert(!verifyGround(f.board,f.policy,o).ok)
})

test('重开时仅允许对应路径数值的浮点噪声，坐标漂移和线宽变化仍停止',async()=>{
  const f=await pourFixture(undefined,true),r=await f.runPour();assert(r.ok)
  const stroke=f.poured[0].pourFills[1]
  stroke.path.getSourceStrictComplex=()=>[[12.5,-32.5,'L',9+1e-14,-32.5]]
  assert.deepEqual(await f.reopen(r.value),r)
  stroke.lineWidth+=1e-14;assert(!(await f.reopen(r.value)).ok)
  stroke.lineWidth=1;stroke.path.getSourceStrictComplex=()=>[[12.5,-32.5,'L',9+1e-12,-32.5]]
  assert(!(await f.reopen(r.value)).ok)
})

test('实测配置按 10 mil 检查异网铺铜间距，8 mil 描边的一半必须扣除',async()=>{
  const f=await pourFixture(undefined,true),r=await f.runPour();assert(r.ok)
  const o=r.value.ground.observation,via=f.board.vias[0],hole=o.poured[0].fills[0].path
  const left=via.x-via.diameter/2-10-4
  hole[1]=rect(left,-165,278,-375);assert(verifyGround(f.board,f.policy,o).ok)
  hole[1]=rect(left+0.01,-165,278,-375)
  const bad=verifyGround(f.board,f.policy,o);assert(!bad.ok);assert.equal(bad.issues[0].path,'/pcb/pour/geometry/1')
})

test('创建 ID 不能仅按数量或回读层次绑定',async()=>{
  const f=await pourFixture(undefined,true)
  const r=await pourGround(f.target,f.board,f.policy,{record:f.record,read:async code=>{
    const data=await f.read(code) as {pourIds?:string[]};data?.pourIds?.reverse();return data
  }})
  assert(!r.ok);assert.deepEqual(f.writes(),['pour','pour','rebuild'])
})

test('铺铜前后分别核验身份、已有布线和落盘，重开只读且原无铺铜守卫仍有效',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok,JSON.stringify(g))
  assert.deepEqual(f.writes(),['pour','pour','rebuild','save'])
  assert.deepEqual(g.value.ground.stitches,[])
  assert(f.events.includes('intent-pcb-pour')&&f.events.indexOf('intent-pcb-pour')<f.events.indexOf('pour'))
  assert(f.events.includes('intent-pcb-pour-save')&&f.events.indexOf('intent-pcb-pour-save')<f.events.indexOf('save'))
  assert.deepEqual(g.value.ground.report.returns.map(v=>v.via),f.board.vias.map(v=>v.id))
  f.events.length=0;f.poured.reverse();f.pours.reverse();f.poured[0].pourFills.reverse()
  assert.deepEqual(await f.reopen(g.value),g)
  assert(!(await f.check(f.board)).ok);assert(!(await f.runPour()).ok)
  f.poured[0].pourFills[0].path.getSourceStrictComplex=()=>[rect(21,-383,160,-293)]
  assert(!(await f.reopen(g.value)).ok);assert.deepEqual(f.writes(),[])
})

test('明确禁接的地焊盘及缺少热焊证据在首次下发前停止',async()=>{
  const f=await pourFixture(),pad=f.pads.find(p=>p.net==='GND')!
  for(const heatWelding of [{connectionMethod:'Non-connected'},undefined]){
    Object.assign(pad,{heatWelding});assert(!(await f.runPour()).ok);assert.deepEqual(f.writes(),[])
  }
})

test('没有安全落孔位置时，写入前即报告布线需修改',async()=>{
  const f=await pourFixture();f.policy.maxReturnMil=25
  assert(!(await f.runPour()).ok);assert.deepEqual(f.writes(),[])
})

async function stitching(){
  const f=await pourFixture(rect(30,-365,107,-205));f.policy.maxReturnMil=80
  return f
}

test('缺近地回流才补孔，原有路线与过孔保持不变，双面落铜和创建回执逐一核对',async()=>{
  const f=await stitching(),plan=planGround(f.board,f.policy),log=new Map<string,unknown>()
  assert(plan.ok);assert.equal(plan.value.stitches.length,1)
  const r=await pourGround(f.target,f.board,f.policy,{read:f.read,record:(name,data)=>{f.record(name,data);log.set(name,data)}})
  assert(r.ok,JSON.stringify(r));assert.deepEqual(f.writes(),['via','pour','pour','rebuild','save'])
  assert(f.events.indexOf('intent-pcb-pour')<f.events.indexOf('via'))
  const {ground,...original}=r.value,{stitches,observation,report}=ground
  assert.deepEqual(original,f.board);assert.deepEqual(stitches,[{...plan.value.stitches[0],id:f.vias[1].primitiveId,type:0,blind:''}])
  assert.deepEqual(report.returns,[{via:f.board.vias[0].id,ground:stitches[0].id,distanceMil:30}])
  for(const key of ['pcb-poured','intent-pcb-pour-save'])assert.deepEqual((log.get(key) as {stitchIds:string[]}).stitchIds,[stitches[0].id])
  assert(verifyGround(r.value,f.policy,observation).ok)
  assert(!verifyGround(f.board,f.policy,observation).ok)
  for(const edit of [{id:original.lines[0].id},{id:observation.pours[0].id},{x:101},{net:'VCC'},{type:1},{blind:'1-2'}]){
    const bad=structuredClone(stitches);Object.assign(bad[0],edit)
    assert(!verifyGround(f.board,f.policy,observation,bad).ok,JSON.stringify(edit))
  }
  f.events.length=0;f.vias.reverse();assert.deepEqual(await f.reopen(r.value),r)
  const saved=structuredClone(f.vias)
  for(const fault of ['missing','extra','collision','replace','swap','move','old','span','hole']){
    const [s,v]=f.vias
    if(fault==='missing')f.vias.shift()
    if(fault==='extra')f.vias.push({...s,primitiveId:'new'})
    if(fault==='collision')s.primitiveId=v.primitiveId
    if(fault==='replace')s.primitiveId='new'
    if(fault==='swap')[s.primitiveId,v.primitiveId]=[v.primitiveId,s.primitiveId]
    if(fault==='move')s.x++
    if(fault==='old')v.x++
    if(fault==='span')s.viaType=1
    if(fault==='hole')s.holeDiameter++
    assert(!(await f.reopen(r.value)).ok,fault);f.vias.splice(0,f.vias.length,...structuredClone(saved))
  }
  assert.deepEqual(f.writes(),[])
})

test('补地写前留证，工程变化、回执不明、未接铜或重复操作绝不重放',async()=>{
  for(const fault of ['log','race','collision','switched','missing','throw','floating']){
    const f=fault==='floating'?await pourFixture():await stitching();f.policy.maxReturnMil=80;f.state.fault=fault
    const result=await f.runPour();assert(!result.ok,fault)
    assert.deepEqual(f.writes(),fault==='floating'?['via','pour','pour','rebuild']:['log','race'].includes(fault)?[]:['via'],fault)
    if(f.writes().length){f.events.length=0;f.state.fault='';assert(!(await f.runPour()).ok);assert.deepEqual(f.writes(),[])}
  }
})

test('重开检查全量 DRC、飞线、原工程、板层与实际铜，检查期间不补写',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok);f.events.length=0
  for(const fault of ['detailed','drc','rat','erc']){
    f.state.fault=fault;assert(!(await f.reopen(g.value)).ok)
  }
  f.state.fault='';f.state.count=4;assert(!(await f.reopen(g.value)).ok)
  f.state.count=2;f.state.project='other';assert(!(await f.reopen(g.value)).ok)
  f.state.project='p';f.traces[0].lineWidth--;assert(!(await f.reopen(g.value)).ok)
  assert.deepEqual(f.writes(),[])
})

for(const [fault,count] of Object.entries({log:0,race:0,erc:0,drc:0,rat:0,'unknown-pour':1,switched:1,'wrong-id':3,
  stale:3,empty:3,detailed:3,'save-race':3,'lost-fill':4,'after-rat':4,failed:4})){
  test(`铺铜中止且禁止重复派发 ${fault}`,async()=>{
    const f=await pourFixture();f.state.fault=fault
    const r=await f.runPour();assert(!r.ok);assert(!JSON.stringify(r).includes('private'));assert(f.writes().length<=count)
    if(count>0)assert(f.writes().length>0)
    if(f.writes().length){f.events.length=0;f.state.fault='';assert(!(await f.runPour()).ok);assert.deepEqual(f.writes(),[])}
  })
}

test('按实填和全部描边验证，铜孤岛、仅点接触、跨孔伪连接、窄颈、错层及异网不放行',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok)
  const original=g.value.ground.observation
  const bad=(name:string,mutate:(data:PourObservation)=>void)=>{
    const data=structuredClone(original);mutate(data);assert(!verifyGround(f.board,f.policy,data).ok,name)
  }
  bad('父项错层',o=>o.poured[0].parent=o.pours[1].id)
  bad('额外图元',o=>o.pours.push({...o.pours[0],id:'other'}))
  bad('填充图元重复',o=>o.poured[0].fills.push(o.poured[0].fills[0]))
  bad('未标定的实填不得附加描边',o=>o.poured[0].fills[0].lineWidth=8)
  bad('缺少一个面',o=>o.poured.pop())
  bad('保留孤岛',o=>Object.assign(o.pours[1],{preserveSilos:true}))
  bad('异网',o=>o.pours[0].net='VCC')
  bad('禁接',o=>o.heat[0].connection='Non-connected')
  bad('孔绕向错误',o=>o.poured[1].fills[0].path.push(rect(30,-370,60,-320)))
  bad('孔重叠',o=>o.poured[1].fills[0].path.push(rect(30,-320,60,-370),rect(45,-345,80,-350)))
  bad('铜面孔与外框夹窄',o=>o.poured[1].fills[0].path.push(rect(22,-320,60,-370)))
  bad('底层大面吞没电源通孔',o=>o.poured[1].fills[0].path=[rect(20,-385,300,-293)])
  bad('异网描边',o=>o.poured[1].fills[1].path=[[130,-310,'L',211,-310]])
  bad('描边超出板边',o=>o.poured[0].fills[1].path=[[15,-330,'L',120,-330]])
  bad('未接地',o=>o.poured[1].fills.forEach(a=>a.path=[rect(20,-385,80,-293)]))
  bad('只覆盖钻孔',o=>o.poured[1].fills.forEach(a=>a.path=[rect(120,-330,130,-320)]))
  bad('地孔只碰到孤立描边，未接入该层实体',o=>{
    o.poured[0].fills[0].path=[rect(175,-252,220,-183)]
    o.poured[0].fills[1].path=[[101,-325,'L',109,-325]]
  })
  bad('孤岛',o=>o.poured[0].fills.push({id:'x',fill:true,lineWidth:0,path:[rect(20,-200,90,-120)]}))
  const island={id:'behind-C1',fill:true,lineWidth:0,path:[rect(189,-245,201,-233)]}
  const sameFace=structuredClone(original);sameFace.poured[0].fills.push(island)
  assert(verifyGround(f.board,f.policy,sameFace).ok,'贴片地盘可在同层接地')
  bad('另一面完全同形但未接通的铜不能借用顶层贴片地盘接地',o=>o.poured[1].fills.push(island))
  bad('只与已有地铜点接触',o=>o.poured[0].fills.push({id:'x',fill:true,lineWidth:0,path:[rect(50,-289,75,-220)]}))
  bad('窄颈',o=>{o.poured[0].fills=[{id:'n',fill:true,lineWidth:0,path:[[20,-385,'L',70,-385,70,-342,85,-342,
    85,-385,160,-385,160,-293,85,-293,85,-340,70,-340,70,-293,20,-293,20,-385]]}]})
  bad('自交',o=>o.poured[0].fills[0].path=[[20,-385,'L',160,-293,160,-385,20,-293,20,-385]])
  bad('未闭合',o=>o.poured[0].fills[0].path[0].splice(-2))
  bad('无实体',o=>o.poured[1].fills.shift())
  bad('过细支线',o=>o.poured[0].fills[1].lineWidth=2)
  assert(!verifyGround(f.board,{...f.policy,maxReturnMil:80},original).ok)
  assert(!verifyGround(f.board,{...f.policy,minNeckMil:NaN},original).ok)
})

function redraw(board:RoutedBoard){
  const result=verifyRoutes({placement:board.placed.placement,board:board.placed.request.board,rules:board.rules},{
    lines:board.lines.map(({id,...l})=>l),vias:board.vias.map(({id,type,blind,...v})=>v)})
  assert(result.ok,JSON.stringify(result));board.route=result.value
}

test('回流焊盘孔环不足时不能凭其它地孔有接触而通过',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok)
  const {board:b,policy}=f,o=g.value.ground.observation,{parts}=b.placed.placement.snapshot,base=parts[0]
  const id='ground-pad',x=125,y=-285
  parts.push({...base,ref:'P3',id:'P3',x,y,bbox:{minX:x-6,maxX:x+6,minY:y-6,maxY:y+6},
    pads:[{...base.pads[1],id,x,y,layer:12,plated:true,hole:8}]})
  o.heat.push({id,connection:null});redraw(b)
  assert(!verifyGround(b,policy,o).ok)
  parts.at(-1)!.pads[0].hole=4;redraw(b);assert(verifyGround(b,policy,o).ok)
})

test('同一信号网络的两处局部绕行共用一个增程上限',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok)
  const {board:b,policy}=f,o=g.value.ground.observation,{parts}=b.placed.placement.snapshot,base=parts[0]
  for(const x of [34,82,58]){
    const ref='N'+x
    parts.push({...base,ref,id:ref,x,y:-332,bbox:{minX:x-6,maxX:x+6,minY:-338,maxY:-326},
      pads:[{...base.pads[0],id:ref+'p',x,y:-332,net:'SIG'}]})
  }
  for(const x of [34,58])b.lines.push({id:'sig'+x,net:'SIG',layer:1,width:7,x1:x,y1:-332,x2:x+24,y2:-332})
  redraw(b)
  o.poured[0].fills.forEach(f=>f.path=[rect(98,-383,160,-293)])
  o.poured[1].fills[0].path.push(rect(41,-326,51,-338),rect(65,-326,75,-338))
  const short=verifyGround(b,{...policy,maxDetourMil:24},o);assert(!short.ok)
  assert.equal(short.issues[0].path,'/pcb/pour/projection/'+(b.lines.length-1))
  const full=verifyGround(b,{...policy,maxDetourMil:48},o);assert(full.ok,JSON.stringify(full))
  const paths=full.value.detours!;assert.deepEqual(paths.map(p=>p.lines),[['sig34'],['sig58']])
  assert.deepEqual(paths[0].path.at(-1),paths[1].path[0]);assert(paths.every(p=>p.extraMil<=24))
  assert(paths[0].extraMil+paths[1].extraMil>24)
  o.poured[1].fills[0].path.splice(1,2,rect(53,-326,63,-338))
  assert(!verifyGround(b,{...policy,maxDetourMil:48},o).ok,'真实的中间焊盘必须核对')
  parts.pop();redraw(b)
  assert(!verifyGround(b,policy,o).ok,'严格模式仍不能跨缝')
  const merged=verifyGround(b,{...policy,maxDetourMil:48},o);assert(merged.ok,JSON.stringify(merged))
  assert.equal(merged.value.signals,2);assert.deepEqual(merged.value.detours![0].lines,['sig34','sig58'])
})

test('信号投影仅扣除端点通孔本身的避让，线中段的狭缝或间断均会阻断',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok)
  const {board:b,policy}=f,o=g.value.ground.observation,{parts}=b.placed.placement.snapshot
  const base=parts[0]
  for(const x of [42,75]){
    const ref='N'+x
    parts.push({...base,ref,id:ref,x,y:-332,bbox:{minX:x-6,maxX:x+6,minY:-338,maxY:-326},pads:[{...base.pads[0],
      id:ref+'p',x,y:-332,net:'SIG',...(x===42?{layer:12,plated:true,hole:4}:{})}]})
  }
  b.lines.push({id:'sig',net:'SIG',layer:1,width:7,x1:42,y1:-332,x2:75,y2:-332});redraw(b)
  o.poured[0].fills.forEach(f=>f.path=[rect(95,-383,160,-293)])
  const path=o.poured[1].fills[0].path
  assert(!verifyGround(b,policy,o).ok,'信号孔淹没')
  path.push(rect(30,-320,54,-344))
  const good=verifyGround(b,policy,o);assert(good.ok,JSON.stringify(good));assert.equal(good.value.signals,1)
  const terminal=parts.at(-2)!.pads[0]
  path[1]=[37,-320,'L',47,-320,54,-327,54,-337,47,-344,37,-344,30,-337,30,-327,37,-320]
  assert(!verifyGround(b,policy,o).ok,'方盘角部净距不足')
  terminal.shape='ELLIPSE';delete terminal.round;redraw(b)
  assert(verifyGround(b,policy,o).ok,'圆盘到斜边的实测净距足够')
  path[1][3]=46;path[1][6]=-328;assert(!verifyGround(b,policy,o).ok,'圆盘斜边净距不足')
  terminal.shape='OVAL';terminal.h=16;Object.assign(parts.at(-2)!.bbox,{minY:-340,maxY:-324});redraw(b)
  const obround=(cut:number)=>[37,-318,'L',42+cut,-318,54,-330+cut,54,-339,47,-346,37,-346,30,-339,30,-325,37,-318]
  path[1]=obround(4.971);assert(verifyGround(b,policy,o).ok,'长圆盘端帽净距超过 6 mil')
  path[1]=obround(4.970);assert(!verifyGround(b,policy,o).ok,'长圆盘端帽净距不足 6 mil')
  terminal.shape='ELLIPSE';terminal.h=12;redraw(b)
  path[1]=rect(30,-320,54,-344)
  path.push(rect(61,-326,66,-340))
  const slit=verifyGround(b,policy,o);assert(!slit.ok,'跨缝');assert.equal(slit.issues[0].path,'/pcb/pour/projection/'+(b.lines.length-1))
  for(const maxDetourMil of [-1,NaN,Infinity,policy.maxReturnMil+1])assert(!planGround(b,{...policy,maxDetourMil}).ok)
  for(const maxDetourMil of [0,4])assert(!verifyGround(b,{...policy,maxDetourMil},o).ok)
  const around=verifyGround(b,{...policy,maxDetourMil:28},o);assert(around.ok,JSON.stringify(around))
  const witness=around.value.detours![0]
  assert.deepEqual(witness.lines,['sig']);assert.equal(witness.layer,2);assert.equal(witness.width,7)
  assert(witness.extraMil>0&&witness.extraMil<=28);assert(witness.offsetMil>=9.5&&witness.offsetMil<=28)
  assert.deepEqual(witness.path.at(-1),{x:75,y:-332})
  path.pop();path.push(rect(61,-321,66,-330));assert(!verifyGround(b,policy,o).ok,'中心线通过但边缘已无地铜')
  path.pop()
  const line=b.lines.at(-1)!;line.x1=53
  b.lines.push({...line,id:'stub',x2:42});redraw(b)
  const split=verifyGround(b,policy,o);assert(split.ok,JSON.stringify(split))
  assert.equal(split.value.signals,1);assert.equal(split.value.excluded,1)
  path[1]=rect(30,-320,55,-344);assert(!verifyGround(b,policy,o).ok,'分段后不能再从拐点扣除一次孔径')
  path[1]=rect(30,-320,54,-344)
  const pad=parts.at(-1)!;pad.x=72;pad.bbox.minX-=3;pad.bbox.maxX-=3
  Object.assign(pad.pads[0],{x:72,layer:12,plated:true,hole:4});line.x2=72;redraw(b)
  path.push(rect(60,-320,84,-344));assert(!verifyGround(b,policy,o).ok,'信号全网都被两端避让遮蔽时不能声称已投影')
})

test('传感器最大本体在两面各创建禁铜区，除正常引出外投影连续，底层铜和顶层描边不得侵入',async()=>{
  const f=await pourFixture(),g=await f.runPour();assert(g.ok)
  const {board:b,policy}=f,o=g.value.ground.observation,{placement}=b.placed,{parts}=placement.snapshot,base=parts[0]
  const ref='S1',x=260,y=-120,pads=['A','B','C','D'].map((net,i)=>({...base.pads[0],net,id:'s'+i,
    number:String(i+1),x:x+(i<2?-27.56:27.56),y:y+(i===0||i===3?15.75:-15.75),w:19.685,h:11.811}))
  parts.push({...base,ref,id:ref,x,y,bbox:{minX:220,maxX:300,minY:-150,maxY:-90},pads})
  placement.thermal=[{sensor:ref,source:base.ref,distanceMm:2}]
  for(const [i,p] of pads.entries()){
    const x=i<2?164:325,y=p.y,id='P'+i
    parts.push({...base,ref:id,id,x,y,bbox:{minX:x-6,maxX:x+6,minY:y-6,maxY:y+6},
      pads:[{...base.pads[0],id:id+'p',x,y,net:p.net}]})
    b.lines.push({id:'sig'+i,net:p.net,layer:1,width:7,x1:p.x,y1:y,x2:x,y2:y})
  }
  redraw(b)
  const plan=planGround(b,policy);assert(plan.ok);assert.deepEqual(plan.value.regions.map(r=>r.layer),[1,2])
  o.regions=plan.value.regions.map(r=>({...r,id:r.name}))
  const region=o.regions[0];assert.deepEqual(region.rules,[7]);assert.equal(region.source[0],x-0.8/0.0254)
  const path=o.poured[1].fills[0].path
  path[0]=[20,-383,'L',160,-383,160,-293,70,-293,70,-185,330,-185,330,-50,20,-50,20,-383]
  assert(!verifyGround(b,policy,o).ok,'底层大面贯穿本体')
  path.push(rect(228,-88,292,-152))
  const good=verifyGround(b,policy,o);assert(good.ok,JSON.stringify(good));assert.equal(good.value.signals,4)
  for(const r of o.regions){
    const [a,c,,d,,,e]=r.source.map(v=>typeof v==='number'?Number(v.toFixed(4)):v)
    Reflect.deleteProperty(r,'name');r.lineWidth=0.2;r.source=[a,c,'L',a,e,d,e,d,c,a,c]
  }
  o.regions.reverse();assert(verifyGround(b,policy,o).ok,'无名称的实测禁铜区仍需完整覆盖本体')
  for(const edit of [{name:'other'},{lineWidth:0.3},{rules:[9]},{layer:1},{source:rect(228.504,-151.4961,291.4961,-88.5039)}]){
    const bad=structuredClone(o);Object.assign(bad.regions[0],edit);assert(!verifyGround(b,policy,bad).ok,JSON.stringify(edit))
  }
  const second=o.regions.pop()!;assert(!verifyGround(b,policy,o).ok,'底层缺禁铜区');o.regions.push(second)
  o.poured[0].fills.push({id:'bad',fill:false,lineWidth:8,path:[[125,-296,'L',125,-120,225,-120]]})
  const bad=verifyGround(b,policy,o);assert(!bad.ok);assert.equal(bad.issues[0].path,'/pcb/pour/geometry/1')
})

test('只解析已查证的直线轮廓，拒绝异常坐标、圆弧、截断或歧义路径',()=>{
  assert.deepEqual(readContour([1,2,'L',3,4,'L',5,6,1,2]),[{x:1,y:2},{x:3,y:4},{x:5,y:6},{x:1,y:2}])
  for(const p of [[],[1,2],[1,2,'L',3],[1,2,'C',3,4],[NaN,2,'L',3,4],[1,2,'L',3,4,'L'],[1,2,'L',1,2]])
    assert.throws(()=>readContour(p))
})
