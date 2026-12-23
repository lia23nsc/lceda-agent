import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import {planPlacement,verifyPlacement,type PlacementInput} from '../src/agents/research/pcb-placement.ts'
import type {PcbPart,PcbSnapshot} from '../src/agents/research/pcb-transfer.ts'
import type {SystemMatch} from '../src/agents/research/system-library.ts'
import {shtDigest} from '../src/agents/research/review.ts'

function fixture(acquisition=false,ep=false):PlacementInput{
  const candidates:Candidate[]=[],library=new Map<string,SystemMatch>(),parts:PcbPart[]=[]
  function add(ref:string,kind:'header'|'controller'|'gate'|'sensor'|'bypass'|'resistor',purpose:string,
    rows:[string,string,number,number][],nf=100){
    const pins=rows.map(([name],i)=>({number:String(i+1),name})),n=pins.length
    const identity={manufacturer:'Demo',mpn:'TEST'+ref,package:kind==='bypass'?'C0603':kind==='resistor'?'R0603':'test'}
    const component={...identity,pads:n,pins,libraryUuid:'library',lcsc:'C'+(candidates.length+1),
      footprintUuid:'f'+ref,symbolUuid:'s'+ref,deviceUuid:'d'+ref}
    const source={source:'library',description:kind,ratedMv:5000} as const
    const base={...source,tolerancePct:1}
    const device=kind==='gate'?component:kind==='controller'||kind==='sensor'?{...component,kind,sha256:kind==='sensor'?shtDigest:ref}:
      {...component,rating:kind==='header'?{...source,kind,count:n,pitchMm:2.54,ratedMa:500}:
        kind==='bypass'?{...base,kind,nf,dielectric:'X7R'}:{...base,kind,ohm:10000,ratedMw:100}}
    library.set(ref,device as SystemMatch)
    candidates.push({id:'K'+(candidates.length+1),source:ref,identity,purpose,query:identity.mpn,
      pins:pins.map(({name,number},i)=>({label:name,number,role:'passive',policy:rows[i][1]?'connect':'must-open',evidenceIds:[ref]}))})
    const header=kind==='header',size=header?60:12
    const pads=rows.map(([,net,x,y],i)=>({number:String(i+1),id:ref+'-'+i,net,x,y,w:size,h:size,
      shape:'RECT' as const,layer:header?12 as const:1 as const,rotation:0,plated:header,hole:header?36:null}))
    const edge=header?48:16
    parts.push({ref,id:'p'+ref,x:7,y:-9,layer:1,rotation:0,footprintUuid:'alias-'+ref,pads,
      bbox:{minX:Math.min(...pads.map(p=>p.x))-edge,minY:Math.min(...pads.map(p=>p.y))-edge,
        maxX:Math.max(...pads.map(p=>p.x))+edge,maxY:Math.max(...pads.map(p=>p.y))+edge}})
  }
  const header=(ref:string,nets:string[])=>add(ref,'header','排针',nets.map((net,i)=>[String(i+1),net,100*i,0]))
  const cap=(ref:string,label:string,nf=100)=>add(ref,'bypass',label,[['1','GND',-20,0],['2','VCC',20,0]],nf)
  header('P8',['VCC','GND','A']);header('P9',['Y','GND'])
  if(acquisition){
    add('U5','controller','主控',[['VDD_1','VCC',-150,68],['VSS_1','GND',-150,46],['VSS_2','GND',150,-56],
      ['VDD_2','VCC',150,-78],['VDDA','VCC',35,150],['VSSA','GND',57,150],['SDA','A',-60,-150],
      ['SCL','Y',-80,-150],['NRST','RESET',-150,-64],['NC','',0,-150]])
    const sensor:[string,string,number,number][]=[['SDA','A',-27.56,15.75],['SCL','Y',-27.56,-15.75],
      ['VDD','VCC',27.56,-15.75],['VSS','GND',27.56,15.75]]
    if(ep)sensor.push(['EP','',0,0])
    add('U8','sensor','温湿度',sensor)
    for(const p of parts.at(-1)!.pads.slice(0,4))Object.assign(p,{w:19.685,h:11.811})
    cap('C8','VDD_2 去耦');cap('C2','VDD_1 去耦');cap('C9','VDDA 旁路',10);cap('C3','VDDA 旁路',1000)
    cap('C4','U8 VDD 去耦');cap('C7','VDD_2 储能',4700)
    add('C1','bypass','复位',[['1','RESET',-20,0],['2','GND',20,0]])
    add('R5','resistor','上拉',[['1','Y',-20,0],['2','VCC',20,0]])
  }else{
    for(const [ref,a,y,capRef] of [['IC2','A','X','C7'],['IC4','X','Y','C2']]){
      add(ref,'gate','逻辑门',[['A',a,-45,30],['GND','GND',-45,-30],['VCC','VCC',45,-30],['Y',y,45,30]])
      cap(capRef,ref+' 旁路去耦')
    }
  }
  const compiled=compileProposal({parts:parts.map(({ref,pads},i)=>({ref,spec:candidates[i].id,
    pins:Object.fromEntries(pads.map(p=>[p.number,p.net||'NC']))}))},{candidates,check:()=>({ok:true,value:null,warnings:[]})})
  assert(compiled.ok,JSON.stringify(compiled.ok?null:compiled.issues))
  const snapshot:PcbSnapshot={projectId:'project',schematicUuid:'schematic',pcbUuid:'pcb',unit:'mil',
    layers:{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null},parts}
  const modules=acquisition?[{id:'控制',refs:['U5','C2','C8','C9','C3','C7']},{id:'采集',refs:['U8','C4','R5']},
    {id:'接口',refs:['P8','P9','C1']}]:undefined
  return {design:{compiled:compiled.value,library},snapshot,modules,
    board:{minX:-200,minY:-1400,maxX:1300,maxY:-200,gapMil:18,marginMil:40,maxBypassMm:4,minThermalMm:9}}
}

test('板框过小、身份及网表不符、去耦或热距离达不到、无效模块和接口均阻断',()=>{
  for(const edit of [(i:PlacementInput)=>i.board.maxX=20,(i:PlacementInput)=>i.board.maxBypassMm=0.01,
    (i:PlacementInput)=>i.board.minThermalMm=80,(i:PlacementInput)=>i.board.gapMil=NaN,
    (i:PlacementInput)=>i.snapshot.layers.layerCount=4,(i:PlacementInput)=>i.snapshot.parts.pop(),
    (i:PlacementInput)=>i.snapshot.parts[0].pads[0].net='A',(i:PlacementInput)=>i.snapshot.parts[0].bbox.maxX=0,
    (i:PlacementInput)=>i.snapshot.parts[0].pads[0].w=350,(i:PlacementInput)=>i.snapshot.parts[0].pads[0].hole=null,
    (i:PlacementInput)=>i.snapshot.parts[2].pads[0].y=46,(i:PlacementInput)=>i.snapshot.parts[2].pads[0].rotation=45,
    (i:PlacementInput)=>i.snapshot.parts[0].id=i.snapshot.parts[1].pads[0].id,
    (i:PlacementInput)=>i.modules![0].refs.push('C1'),(i:PlacementInput)=>i.ports=[{ref:'C7',edge:'top'}],
    (i:PlacementInput)=>i.ports=[{ref:'P9',edge:'bottom'},{ref:'P9',edge:'right'}],
    (i:PlacementInput)=>i.design.compiled.mapping.get('C2')!.purpose='VDD_2 去耦']){
    const i=fixture(true);edit(i);const r=planPlacement(i)
    assert(!r.ok&&!('value' in r),String(edit))
  }
})

test('双门按实际电源与回流脚成对核对，排针序号按板边方向旋转，支持偏置原点及反向',()=>{
  const i=fixture();i.ports=[{ref:'P8',edge:'left'},{ref:'P9',edge:'bottom',reverse:true}]
  const original=structuredClone(i),result=planPlacement(i)
  assert(result.ok,JSON.stringify(result.ok?null:result.issues));assert.deepEqual(i,original)
  const {snapshot,moves,capacitors,checks}=result.value
  assert.deepEqual(capacitors.map(c=>c.powerPins.join(':')).sort(),['IC2.3:C7.2','IC4.3:C2.2'])
  assert.equal(checks.length,4);assert(checks.every(c=>c.status==='pass'))
  assert.equal(moves.length,snapshot.parts.length)
  const [a,b]=['P8','P9'].map(ref=>snapshot.parts.find(p=>p.ref===ref)!)
  assert(a.pads[0].y>a.pads[1].y&&b.pads[0].x>b.pads[1].x)
  assert.equal(a.bbox.minX,i.board.minX+i.board.marginMil)
  assert.equal(b.bbox.minY,i.board.minY+i.board.marginMil)
  i.snapshot.parts.reverse().forEach(p=>p.pads.reverse())
  assert.deepEqual(planPlacement(i),result)
})

test('同网多路逐个绑定对应电源与地，传感器与热源有足够外廓净距，复位不算电源去耦',()=>{
  const i=fixture(true),r=planPlacement(i)
  assert(r.ok,JSON.stringify(r.ok?null:r.issues))
  const {capacitors,thermal,snapshot}=r.value
  assert.deepEqual(r.value.keepouts,[],'普通 NC 仅限本面')
  const primary=snapshot.parts.find(p=>p.ref==='U5')!.bbox
  assert.equal(primary.maxX+primary.minX,i.board.maxX+i.board.minX)
  assert.equal(primary.maxY+primary.minY,i.board.maxY+i.board.minY)
  assert.deepEqual(capacitors.map(c=>c.powerPins.join(':')+'/'+c.returnPins[0]).sort(),[
    'U5.1:C2.2/U5.2','U5.4:C7.2/U5.3','U5.4:C8.2/U5.3','U5.5:C3.2/U5.6','U5.5:C9.2/U5.6','U8.3:C4.2/U8.4'])
  assert.equal(thermal.length,1);assert(thermal[0].distanceMm>=9)
  assert(verifyPlacement(i,snapshot).ok)
  const {parts}=snapshot
  for(const {bbox:a,ref} of parts){
    assert(a.minX>=-160&&a.maxX<=1260&&a.minY>=-1360&&a.maxY<=-240)
    for(const {bbox:b,ref:other} of parts)if(ref!==other)
      assert(Math.max(a.minX-b.maxX,b.minX-a.maxX,a.minY-b.maxY,b.minY-a.maxY)>=i.board.gapMil)
  }
})

test('原厂要求传感器下仅四个功能焊盘，额外未连网 EP、偏心封装或缺少原厂依据均拒绝布局',()=>{
  assert(!planPlacement(fixture(true,true)).ok)
  const i=fixture(true),p=i.snapshot.parts.find(p=>p.ref==='U8')!
  p.pads[0].x+=2
  assert(!planPlacement(i).ok)
  p.pads[0].x-=2
  Object.assign(i.design.library.get('U8')!,{sha256:'unverified'})
  assert(!planPlacement(i).ok)
})

test('传感器原厂焊盘可整体旋转，交换一对实际焊盘位置不放行',()=>{
  const i=fixture(true),p=i.snapshot.parts.find(p=>p.ref==='U8')!
  p.bbox={minX:-34,maxX:34,minY:-48,maxY:48};p.rotation=90
  for(const a of p.pads)Object.assign(a,{x:-a.y,y:a.x,rotation:90})
  assert(planPlacement(i).ok)
  for(const a of p.pads.slice(0,2))a.x=-a.x
  assert(!planPlacement(i).ok)
})

test('电源与地改名后按核准脚表和实测焊盘确定网络，不能固定依赖 VCC 名称',()=>{
  const i=fixture(true),{compiled}=i.design
  const rename=(net:string)=>net==='VCC'?'V3P3':net==='GND'?'RETURN':net
  for(const p of compiled.parts)for(const pin in p.pins)p.pins[pin]=rename(p.pins[pin])
  for(const n of compiled.wiring.nets)n.name=rename(n.name)
  for(const p of i.snapshot.parts)for(const pad of p.pads)pad.net=rename(pad.net)
  const r=planPlacement(i)
  assert(r.ok&&r.value.capacitors.length===6&&r.value.capacitors.every(c=>c.supply==='V3P3'&&c.ground==='RETURN'))
})

test('同一对供电脚的并联去耦按两条电流路径对齐，避免后放的储能件挡住回流',()=>{
  const i=fixture(true)
  i.board.maxBypassMm=5
  const chip=i.snapshot.parts.find(p=>p.ref==='U5')!
  chip.bbox={minX:-190,minY:-190,maxX:190,maxY:190}
  for(const c of i.snapshot.parts.filter(p=>['C8','C7','C9','C3'].includes(p.ref))){
    c.bbox={minX:-55,minY:-30,maxX:55,maxY:30}
    for(const a of c.pads)Object.assign(a,{w:30,h:36,x:Math.sign(a.x)*27})
  }
  const r=planPlacement(i);assert(r.ok)
  for(const refs of [['C8','C7'],['C9','C3']]){
    const [c,d]=refs.map((ref):PcbPart=>r.value.snapshot.parts.find(p=>p.ref===ref)!)
    assert.equal(c.rotation,d.rotation)
    for(const a of c.pads){
      const b=d.pads.find(p=>p.net===a.net)!
      assert(a.x===b.x||a.y===b.y)
    }
  }
})

test('同一电源网上的储能电容不能替代局部去耦，核准方案和候选的归属须一致',()=>{
  const i=fixture(true),{compiled}=i.design
  compiled.plan.parts.find(p=>p.ref==='C8')!.purpose='VDD_1 去耦'
  assert(!planPlacement(i).ok,'不能忽略核准用途与候选冲突')
  compiled.mapping.get('C8')!.purpose='VDD_1 去耦'
  assert(!planPlacement(i).ok,'VDD_2 只剩下储能电容')
})

test('重开逐脚核对工程、姿态、外廓、焊盘几何及网络，不能只看中心或元件数量',()=>{
  const i=fixture();i.ports=[{ref:'P8',edge:'left'}]
  const r=planPlacement(i);assert(r.ok)
  for(const edit of [(s:PcbSnapshot)=>s.projectId='other',(s:PcbSnapshot)=>s.pcbUuid='other',
    (s:PcbSnapshot)=>s.parts[0].rotation+=90,(s:PcbSnapshot)=>s.parts[0].x+=5,
    (s:PcbSnapshot)=>s.parts[0].bbox.maxY+=20,(s:PcbSnapshot)=>s.parts[0].pads[0].y+=1,
    (s:PcbSnapshot)=>s.parts[0].pads[1].net='BAD',(s:PcbSnapshot)=>s.parts[0].footprintUuid='bad']){
    const actual=structuredClone(r.value.snapshot);edit(actual);assert(!verifyPlacement(i,actual).ok,String(edit))
  }
  const reread=structuredClone(r.value.snapshot)
  reread.parts[0].x+=0.015;reread.parts[0].pads[1].rotation-=360
  const checked=verifyPlacement(i,reread)
  assert(checked.ok&&checked.value.snapshot.parts[0].x===reread.parts[0].x)
  reread.parts.find(p=>p.ref==='P8')!.bbox.minX-=0.02
  assert(!verifyPlacement(i,reread).ok,'实测外廓间距不足仍须拒绝')
})

test('绝对焊盘两次读数各量化至 0.1 mil，核对相对原点的误差，宽高和角度仍须严格相等',()=>{
  const i=fixture();i.ports=[{ref:'P8',edge:'left'}]
  const p=i.snapshot.parts[0]
  for(const a of p.pads)a.h=65.2
  p.y+=0.049
  const r=planPlacement(i);assert(r.ok)
  const s=structuredClone(r.value.snapshot),placed=s.parts.find(a=>a.ref===p.ref)!
  const a=placed.pads[0]
  assert.equal(placed.rotation,270)
  assert.deepEqual([a.w,a.h,a.rotation],[60,65.2,270])
  a.x+=0.096
  const verified=verifyPlacement(i,s)
  assert(verified.ok)
  assert.deepEqual(verified.value.snapshot,s)
  a.x+=0.005
  assert(!verifyPlacement(i,s).ok)
  a.x-=0.005
  placed.x-=0.012
  assert(!verifyPlacement(i,s).ok,'不能叠加器件和焊盘位置容差')
  placed.x+=0.012
  Object.assign(a,{w:a.h,h:a.w})
  assert(!verifyPlacement(i,s).ok)
})

test('板边和器件间距包络包含旋转后的焊盘，不能用高精度外廓忽略焊盘读数外伸',()=>{
  const i=fixture();i.ports=[{ref:'P8',edge:'left'}]
  for(const a of i.snapshot.parts[0].pads)a.h=96.1
  const r=planPlacement(i);assert(r.ok)
  const p=r.value.snapshot.parts.find(a=>a.ref==='P8')!
  assert(p.pads.every(a=>a.x-a.h/2>=i.board.minX+i.board.marginMil))
  assert(verifyPlacement(i,r.value.snapshot).ok)
})

test('偏心传感器靠近板角时，电容须在供电和地脚共同的直出方向',()=>{
  const i=fixture(true),sensor=i.snapshot.parts.find(p=>p.ref==='U8')!
  sensor.bbox={minX:-42.8565,maxX:37.4025,minY:-34.496,maxY:34.496}
  const c=i.snapshot.parts.find(p=>p.ref==='C4')!
  c.bbox={minX:-59.721,maxX:59.725,minY:-32.954,maxY:32.957}
  Object.assign(i.board,{minX:0,minY:0,maxX:1600,maxY:1200,gapMil:20,maxBypassMm:5})
  const r=planPlacement(i);assert(r.ok)
  const [u,cap]=[sensor,c].map(p=>r.value.snapshot.parts.find(q=>q.ref===p.ref)!)
  for(const pad of u.pads.slice(2)){
    const axis=pad.rotation%180?'y':'x',centre=u.pads.reduce((sum,p)=>sum+p[axis]/4,0)
    const target=cap.pads.find(a=>a.net===pad.net)!
    assert((pad[axis]-centre)*(target[axis]-pad[axis])>0)
  }
})

function compact(w=500,h=740){
  const i=fixture(true)
  Object.assign(i.board,{minX:0,minY:0,maxX:w,maxY:h,minThermalMm:1,maxBypassMm:5})
  for(const p of i.snapshot.parts.filter(a=>['C1','R5'].includes(a.ref)))p.bbox={minX:-70,maxX:70,minY:-42,maxY:42}
  i.sides='prefer-top'
  return i
}

test('未授权翻面时保持全顶，宽板顶层优先不改变原布局，未知策略阻断',()=>{
  const i=fixture(true),top=planPlacement(i)
  assert(top.ok&&top.value.snapshot.parts.every(p=>p.layer===1))
  assert.deepEqual(planPlacement({...i,sides:'prefer-top'}),top)
  assert.deepEqual(planPlacement({...i,sides:'top'}),top)
  assert(!planPlacement({...i,sides:'bottom' as 'top'}).ok)
  assert(!planPlacement({...compact(),sides:undefined}).ok)
})

test('紧凑板只翻最少数量的辅助件，避开同面器件、贯通排针和传感器全层禁区',()=>{
  for(const [w,h,count] of [[520,760,1],[500,740,2]]){
    const i=compact(w,h),original=structuredClone(i)
    assert(!planPlacement({...i,sides:'top'}).ok)
    const r=planPlacement(i);assert(r.ok,JSON.stringify(r.ok?null:r.issues));assert.deepEqual(i,original)
    const {snapshot,moves}=r.value,back=snapshot.parts.filter(p=>p.layer===2)
    assert.equal(back.length,count)
    assert.deepEqual(moves.filter(m=>m.layer===2).map(m=>m.ref),back.map(p=>p.ref))
    for(const p of back){
      assert(['C1','R5'].includes(p.ref)&&p.pads.every(a=>a.layer===2))
      const a=p.bbox
      for(const other of snapshot.parts.filter(o=>o!==p&&(o.layer===2||o.ref==='U8'||o.pads.some(z=>z.plated)))){
        const b=other.bbox
        assert(Math.max(a.minX-b.maxX,b.minX-a.maxX,a.minY-b.maxY,b.minY-a.maxY)>=i.board.gapMil,other.ref)
      }
    }
    assert(verifyPlacement(i,snapshot).ok)
    i.snapshot.parts.reverse().forEach(p=>p.pads.reverse())
    assert.deepEqual(planPlacement(i),r)
  }
})

test('底层镜像同时变换偏心原点和焊盘，回读拒绝错面、错向、跨脚互换',()=>{
  const i=compact(520,760),source=i.snapshot.parts.find(a=>a.ref==='C1')!
  source.bbox={minX:-42,maxX:42,minY:-70,maxY:70}
  for(const a of [source,...source.pads])Object.assign(a,{rotation:90,x:-a.y,y:a.x})
  const r=planPlacement(i);assert(r.ok)
  const {snapshot}=r.value,p=snapshot.parts.find(a=>a.ref==='C1')!
  assert.equal(p.layer,2)
  const cos=Math.round(Math.cos(p.rotation*Math.PI/180)),sin=Math.round(Math.sin(p.rotation*Math.PI/180))
  for(const [n,a] of p.pads.entries()){
    const x=a.x-p.x,y=a.y-p.y
    assert.equal(a.rotation,p.rotation)
    assert.deepEqual([a.number,a.net,cos*x+sin*y,cos*y-sin*x],[String(n+1),n?'GND':'RESET',n?13:-27,-9])
  }
  for(const mutate of [(a:PcbPart)=>a.layer=1,(a:PcbPart)=>a.pads[0].layer=1,
    (a:PcbPart)=>a.pads[1].rotation+=180,(a:PcbPart)=>a.pads[1].y+=1,
    (a:PcbPart)=>{const [u,v]=a.pads;[u.x,v.x]=[v.x,u.x];[u.y,v.y]=[v.y,u.y]}]){
    const s=structuredClone(snapshot);mutate(s.parts.find(a=>a.ref===p.ref)!)
    assert(!verifyPlacement(i,s).ok,String(mutate))
  }
})

test('底面贴片和顶面排针恰好满足净距时，回读容差不能抵消通孔避让不足',()=>{
  const i=compact(600,640),r=planPlacement(i);assert(r.ok)
  const {snapshot}=r.value,[c,h]=['C1','P8'].map(ref=>snapshot.parts.find(a=>a.ref===ref)!)
  assert.equal(c.layer,2);assert(h.pads.every(a=>a.layer===12))
  assert.equal(c.bbox.minY-h.bbox.maxY,i.board.gapMil)
  assert(verifyPlacement(i,snapshot).ok)
  c.bbox.minY-=0.02
  assert(!verifyPlacement(i,snapshot).ok)
})

test('不得将通孔、极性或没有库证据的辅助件及超大贴片作为底面候选',()=>{
  for(const change of [(p:PcbPart)=>Object.assign(p.pads[0],{layer:12,plated:true,hole:6}),
    (p:PcbPart)=>p.bbox.maxX=150,(_p:PcbPart,d:SystemMatch)=>Object.assign(d,{rating:{kind:'bypass'}}),
    (_p:PcbPart,d:SystemMatch)=>'rating' in d&&Object.assign(d.rating,{dielectric:'electrolytic'}),
    (_p:PcbPart,d:SystemMatch)=>'rating' in d&&Object.assign(d.rating,{description:'有极性钽电容'})]){
    const i=compact(500,740)
    change(i.snapshot.parts.find(p=>p.ref==='C1')!,i.design.library.get('C1')! as SystemMatch)
    assert(!planPlacement(i).ok,String(change))
  }
})
