import assert from 'node:assert/strict'
import test from 'node:test'
import {planStack,verifyStack,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {planStackChanges,prepareStackSource} from '../src/agents/research/pcb-stack-source.ts'
import {verifyStackDocuments,verifyStackEvidence,verifyStackReadings} from '../src/agents/research/pcb-stack-evidence.ts'

function fixture(n=4){
  const input:StackInput={profile:n===4?'JLC04161H-7628':n===6?'JLC06161H-3313':'JLC08161H-7628',ground:'GND',
    roles:Array.from({length:n},(_,i)=>i===0||i===n-1?{kind:'signal',reference:i===0?2:n-1}:{kind:'ground'}),
    rules:{signalMil:7,powerMil:10,groundMil:10,clearanceMil:6,edgeMil:12,viaHoleMil:10,viaDiameterMil:20,stepMil:5,
      via:'through',finish:'ENIG'}}
  const ids=[1,...Array.from({length:n-2},(_,i)=>15+i),2]
  const mask=(id:number,type:string,z:number)=>({layerId:id,layerType:type,kind:'other',material:'',thickness:0.394,
    permittivity:3.3,lossTangent:0.02,isKeepIsland:true,zIndex:z})
  const rows=[mask(5,'TOP_SOLDER_MASK',3),...ids.flatMap((layerId,i)=>{
    const copper={layerId,layerType:i===0?'TOP':i===n-1?'BOTTOM':'SIGNAL',kind:'copper',material:null,
      thickness:i===0?1.379:i===n-1?1.378:1.37795,permittivity:0,lossTangent:0,isKeepIsland:true,zIndex:i===n-1?9000:1000+Math.max(0,2*i-1)}
    return i===n-1?[copper]:[copper,{...copper,layerId:361+i,layerType:'SUBSTRATE',kind:'dielectric',material:i?'PP':'FR4',
      thickness:i?0.46528272727272724:59.449,permittivity:4.5,zIndex:1000+Math.max(1,2*i)}]
  }),mask(6,'BOT_SOLDER_MASK',10000)]
  const layers=ids.map(id=>({id,type:'SIGNAL',layerStatus:1}))
  const stack={count:n,layers,stackup:{unit:'mil',layers:rows,totalThickness:rows.reduce((s,l)=>s+l.thickness,0)}}
  const phys=rows.map(({layerId,layerType,kind,...body},i)=>JSON.stringify({type:'LAYER_PHYS',ticket:62+i,
    id:JSON.stringify(['LAYER_PHYS',layerId])})+'||'+JSON.stringify(body)+'|').reverse()
  const source=['{"type":"DOCHEAD"}||{"docType":"PCB"}|',...phys,'{"type":"LAYER"}||{"id":1}|',''].join('\r\n')
  return {input,reading:{phys,stack},source}
}

test('4.1 物理行与同次官方叠层缺行、多行、错层、单位或任一字段冲突均不给修改方案',()=>{
  type Reading=ReturnType<typeof fixture>['reading']
  for(const edit of [(a:Reading)=>a.phys.pop(),(a:Reading)=>a.phys.push(a.phys[0]),(a:Reading)=>a.phys[0]=a.phys[1],
    (a:Reading)=>a.stack.count=6,(a:Reading)=>a.stack.stackup.unit='mm',(a:Reading)=>a.stack.stackup.totalThickness+=1,
    (a:Reading)=>a.stack.stackup.layers[2].thickness+=0.001,(a:Reading)=>a.stack.stackup.layers[2].material='PP',
    (a:Reading)=>a.stack.stackup.layers[1].isKeepIsland=false,(a:Reading)=>a.stack.stackup.layers[0].lossTangent=0,
    (a:Reading)=>a.stack.stackup.layers[2].permittivity=4.4,(a:Reading)=>a.stack.stackup.layers[1].zIndex=998,
    (a:Reading)=>a.phys[1]=a.phys[1].replace('"thickness"','"thickness":1,"thickness"'),
    (a:Reading)=>a.phys[1]=a.phys[1].replace('"material"','"unused":1,"material"'),
    (a:Reading)=>a.phys[1]=a.phys[1].slice(0,-1)]){
    const {input,reading}=fixture();edit(reading)
    const r=planStackChanges(input,reading)
    assert(!r.ok&&!('value' in r),String(edit))
  }
})

test('源码变动、未识别物理行或重复行，保留原文且拒绝输出局部结果',()=>{
  const {input,reading,source}=fixture()
  for(const text of [source.replace('59.449','59.448'),source.replace('"ticket":62','"ticket":112'),
    source+reading.phys[1],source+'{"type":"LAYER_PHYS"}||bad|',source.replace(reading.phys[2],''),'']){
    const r=prepareStackSource(input,reading,text)
    assert(!r.ok&&!('value' in r))
  }
})

test('4.1 仅物理铜和介质厚度允许按 mil 三位小数序列化，仍逐行比较 SDK 原值',()=>{
  const {input,reading,source}=fixture(),round=(s:string)=>s.replaceAll('1.37795','1.378').replaceAll('0.46528272727272724','0.465')
  reading.phys=reading.phys.map(round)
  const plan=prepareStackSource(input,reading,round(source));assert(plan.ok)
  assert.deepEqual(plan.value.changes.map(c=>c.layerId),[361,15,362,16,363])
  for(const [key,value] of [['1.378','1.3779'],['0.465','0.466'],['0.465','0.4651']]){
    const phys=reading.phys.map(line=>line.replace(`"thickness":${key},`,`"thickness":${value},`))
    assert(!planStackChanges(input,{...reading,phys}).ok)
  }
  const rows=reading.stack.stackup.layers
  rows[0].thickness+=0.0001;rows.at(-1)!.thickness-=0.0001
  assert(!planStackChanges(input,reading).ok)
})

test('已在板厂厚度精度内的外层铜箔保留原行，非预期的重复物理顺序不擅自修复',()=>{
  const {input,reading}=fixture()
  const plan=planStackChanges(input,reading);assert(plan.ok)
  assert(!plan.value.changes.some(c=>c.layerId===1||c.layerId===2))
  const row=reading.stack.stackup.layers[4],idx=reading.phys.length-1-4
  reading.phys[idx]=reading.phys[idx].replace(`"zIndex":${row.zIndex}`,`"zIndex":${row.zIndex-1}`)
  row.zIndex--
  assert(!planStackChanges(input,reading).ok)
})

for(const n of [4,6,8])test(`预检 ${n} 层试片只改铜厚、介质、介电常数和冲突层序，保持其余行和换行符`,()=>{
  const data=fixture(n),original=structuredClone(data),{input,reading,source}=data
  reading.stack.stackup.layers[1].thickness+=Number.EPSILON
  const result=prepareStackSource(input,reading,source)
  assert(result.ok,JSON.stringify(result.ok?null:result.issues))
  const {changes,expected}=result.value
  assert(changes.length>0&&changes.every(c=>![5,6].includes(c.layerId)))
  assert.equal(result.value.source,changes.reduce((s,c)=>s.replace(c.before,c.after),source))
  for(const c of changes){
    const [head,a]=c.before.slice(0,-1).split('||'),[newHead,b]=c.after.slice(0,-1).split('||')
    assert.equal(head,newHead)
    const prior=JSON.parse(a),next=JSON.parse(b)
    assert.equal(prior.lossTangent,next.lossTangent)
    assert.equal(prior.isKeepIsland,next.isKeepIsland)
    if(c.layerId<361)assert.equal(prior.material,next.material)
  }
  assert(verifyStack(input,expected).ok)
  const phys=result.value.source.split('\r\n').filter(s=>s.includes('LAYER_PHYS'))
  const repeat=prepareStackSource(input,{phys,stack:expected},result.value.source)
  assert(repeat.ok&&!repeat.value.changes.length&&repeat.value.source===result.value.source)
  reading.stack.stackup.layers[1].thickness-=Number.EPSILON
  assert.deepEqual(data,original)
})

// Simulation only. A real pair of receipts must be acquired independently by the host.
function simulated(n=4){
  const {input,reading,source}=fixture(n),preview=prepareStackSource(input,reading,source)
  assert(preview.ok)
  const target={projectId:'test-project',pcbUuid:'test-board'}
  const stack=preview.value.expected as typeof reading.stack,phys=preview.value.source.split('\r\n').filter(s=>s.includes('LAYER_PHYS'))
  const saved={...target,sessionId:'saved',stack,phys},reopened={...structuredClone(saved),sessionId:'reopened'}
  return {input,target,saved,reopened}
}

test('板厂摘要标签不能替代原始文件，自报摘要不能替代审核时固定的版本',()=>{
  const {input,target,saved,reopened}=simulated(),plan=planStack(input)
  assert(plan.ok)
  const fakes=new Map(plan.value.sources.map(s=>[s.sha256,Buffer.from(s.url)]))
  for(const documents of [new Map(),fakes,{} as typeof fakes]){
    const check=verifyStackDocuments(input,documents)
    assert(!check.ok&&check.issues[0].code==='STACK_DOCUMENT'&&check.issues[0].evidenceIds[0]===plan.value.sources[0].sha256)
    assert(!verifyStackEvidence(input,documents,target,saved,reopened).ok)
  }
})

test('跨工程、跨板、同会话或缺物理行的预览不能充当持久化证据',()=>{
  const {input,target,saved,reopened}=simulated()
  for(const change of [{projectId:'other'},{pcbUuid:'other'},{sessionId:'saved'},{sessionId:''},{phys:[]},{phys:fixture().reading.phys}])
    assert(!verifyStackReadings(input,target,saved,{...reopened,...change}).ok)
  assert(!verifyStackReadings(input,{...target,pcbUuid:'other'},saved,reopened).ok)
  assert(!verifyStackReadings(input,target,{...saved,phys:[]},reopened).ok)
})

test('两次独立读数各自合格仍拒绝同刻源行与 SDK 同步漂移',()=>{
  const {input,target,saved,reopened}=simulated()
  const row=reopened.stack.stackup.layers[2]
  row.lossTangent=0.001
  const i=reopened.phys.length-3
  reopened.phys[i]=reopened.phys[i].replace('"lossTangent":0,','"lossTangent":0.001,')
  assert(verifyStack(input,reopened.stack).ok&&planStackChanges(input,reopened).ok)
  const result=verifyStackReadings(input,target,saved,reopened)
  assert(!result.ok&&result.issues[0].code==='STACK_DRIFT')
})

test('铜厚一增一减保持总厚相同，源行按三位小数与 SDK 一致也不能替代逐层板厂核对',()=>{
  const {input,target,saved,reopened}=simulated()
  for(const reading of [saved,reopened])for(const [index,delta] of [[3,0.0151],[5,-0.0151]]){
    const row=reading.stack.stackup.layers[index],old=row.thickness
    row.thickness+=delta
    const i=reading.phys.length-1-index
    reading.phys[i]=reading.phys[i].replace(`"thickness":${old},`,`"thickness":${row.thickness.toFixed(3)},`)
  }
  const check=verifyStackReadings(input,target,saved,reopened)
  assert(!check.ok&&check.issues.filter(i=>i.code==='STACK_THICKNESS').length===2)
})

test('模拟多层叠层回读只给出相邻参考层及绑定摘要，保留参考地连续性、阻抗和成品为未验',()=>{
  for(const n of [4,6,8]){
    const {input,target,saved,reopened}=simulated(n)
    reopened.phys.reverse()
    const result=verifyStackReadings(input,target,saved,reopened)
    assert(result.ok)
    const {plan,referenceContinuity,impedance,finishedBoard,receiptSha256}=result.value
    assert.deepEqual([referenceContinuity,impedance,finishedBoard],Array(3).fill('UNVERIFIED'))
    assert.equal(plan.copper.at(-1)?.referenceId,15+n-3)
    assert.match(receiptSha256,/^[0-9a-f]{64}$/)
    const changed=verifyStackReadings(input,target,saved,{...reopened,sessionId:'new'})
    assert(changed.ok&&changed.value.receiptSha256!==receiptSha256)
    assert(!JSON.stringify(result.value).includes(target.pcbUuid))
  }
})
