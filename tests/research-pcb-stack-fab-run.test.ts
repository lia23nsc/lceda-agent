import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{type TestContext} from 'node:test'
import {exportStackFabrication,verifyStackFabrication} from '../src/agents/research/pcb-stack-fab-run.ts'
import {stackRouteFixture,stackSystemFixture} from './research-pcb-stack-route-fixture.ts'
import {mockManufacture,packageData,xy,zip} from './research-pcb-fab-fixture.ts'

const inner='Gerber_InnerLayer2.G2'
async function fixture(t:TestContext,system=false){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'agent-stack-fab-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const f=await (system?stackSystemFixture():stackRouteFixture()),r=await f.run();assert(r.ok,JSON.stringify(r));f.events.length=0
  const board=r.value,data=packageData(board,f.target.input.design.library),calls:string[]=[],state={fault:''}
  mockManufacture(f,data,(name,b)=>{
    calls.push(name)
    if(state.fault==='switch')f.state.project='other'
    if(state.fault==='stack')f.current.phys.pop()
    if(state.fault==='drift')f.state.fault='detailed'
    if(state.fault==='mask')writeFileSync(join(dir,'build','pcb-mask-source.json'),'{}')
    return new Blob([new Uint8Array(b)])
  })
  const io={...f.io,sessionId:'fab'},run=()=>exportStackFabrication(f.target,board,dir,io)
  return {...f,board,data,calls,dir,io,run,stateFab:state,output:join(dir,'build','fab')}
}

test('八层制造归档区分首末内层铜形，标题正确但交换实铜仍须拒绝',async t=>{
  const f=await fixture(t,true),g=f.data.gerber
  const first='Gerber_InnerLayer1.G1',last='Gerber_InnerLayer6.G6'
  const other=g[last].replace('InnerLayer6','InnerLayer1')
  assert(other!==g[first],'反例需要不同的首末内层实铜')
  for(const layer of [first,last]){
    assert(!g[layer].includes('NaN'),layer+' 含无效坐标')
    assert(/^G0[23]X-?\d+Y-?\d+I-?\d+J-?\d+D01\*$/m.test(g[layer]),layer+' 缺少圆弧描边')
  }
  const result=await f.run()
  assert(result.ok,JSON.stringify(result.ok?null:result.issues))
  const proof=result.value,verify=(p=proof)=>verifyStackFabrication(f.target,f.board,f.dir,p)
  assert.deepEqual(proof.layers,[1,15,16,17,18,19,20,2])
  assert.deepEqual(proof.report.planes.map(p=>p.layer),[15,17,18,20])
  assert.deepEqual(proof.report.powerPlanes?.map(p=>[p.layer,p.net]),[[16,'VCC'],[19,'VCC']])
  assert.deepEqual(f.calls,['gerber','bom','pickplace']);assert.deepEqual(f.writes(),[])
  f.events.length=0
  assert.deepEqual(await verify(),result)
  async function replaced(kind:'gerber'|'bom'|'pickplace',bytes:Buffer,path:string){
    const changed=structuredClone(proof),file=changed.files.find(x=>x.kind===kind)!
    const original=readFileSync(file.path)
    assert(!original.equals(bytes),kind)
    try{
      writeFileSync(file.path,bytes);file.bytes=bytes.length;file.sha256=createHash('sha256').update(bytes).digest('hex')
      const checked=await verify(changed)
      assert(!checked.ok,kind);assert.equal(checked.issues[0].path,path)
    }finally{writeFileSync(file.path,original)}
  }
  await replaced('gerber',zip({...g,[first]:other,[last]:g[first].replace('InnerLayer1','InnerLayer6')}),'/stack/gerber')
  const pads=f.board.input.placement.snapshot.parts.flatMap(p=>p.pads)
  for(const plane of proof.report.powerPlanes!){
    const anchor=[...pads,...f.board.observed.vias].find(p=>plane.supplyIds.includes(p.id))!
    assert(anchor&&anchor.net===plane.net)
    const n=proof.layers.indexOf(plane.layer),key='Gerber_InnerLayer'+n+'.G'+n
    const cut=g[key].replace(xy(anchor.x,anchor.y)+'D03*','')
    assert.notEqual(cut,g[key]);await replaced('gerber',zip({...g,[key]:cut}),'/stack/gerber')
  }
  const strings='xl/sharedStrings.xml',bom=f.data.bom,mpn=f.target.input.design.library.get('U7')!.mpn
  await replaced('bom',zip({...bom,[strings]:bom[strings].replace('>'+mpn+'<','>changed<')}),'/pcb/fab/bom')
  const pick=f.data.pick.replace(/"-?\d+\.\d+mm"/,'"999.000mm"')
  await replaced('pickplace',Buffer.from('\ufeff'+pick,'utf16le'),'/pcb/fab/pickplace')
  assert.deepEqual(await verify(),result);assert.deepEqual(f.events,[])
})

for(const fault of ['pad','stack','global','drc'])test('八层重开焊盘、层数、全局网络或 DRC 详情异常须在导出前停止 '+fault,async t=>{
  const f=await fixture(t,true)
  if(fault==='pad')f.pads[0].pad[1]=Number(f.pads[0].pad[1])+1
  if(fault==='stack')f.current.phys.splice(2,2)
  if(fault==='global'){
    const get=f.eda.sch_Net.getCurrentProjectAllNets
    f.eda.sch_Net.getCurrentProjectAllNets=()=>{
      const tree=get();tree[0].nets[0].wires[0].globalNetName+='-changed';return tree
    }
  }
  if(fault==='drc')Reflect.deleteProperty(Reflect.get(f.eda,'pcb_Drc'),'checkDetailed')
  const result=await f.run()
  assert(!result.ok);assert.equal(result.issues[0].path,fault==='global'?'/global':'/stack/route/read')
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.writes(),[]);assert(!existsSync(f.output))
})

test('四层制造不接受同会话、种子会话或失真的保存证据，阻断时不读 SDK、不落盘',async t=>{
  const f=await fixture(t)
  for(const sessionId of ['',' fab','route','saved','reopened']){
    f.io.sessionId=sessionId;assert(!(await f.run()).ok,sessionId)
  }
  f.io.sessionId='fab'
  for(const [o,k,v] of [[f.board,'drc',false],[f.board,'complete',false],[f.board,'ratlines',1],[f.board.observed,'stitches',[]],
    [f.board.reading,'phys',[]],[f.board.report,'planes',[]],[f.target,'stack',undefined]] as const){
    const old=Reflect.get(o,k);Reflect.set(o,k,v);assert(!(await f.run()).ok,k);Reflect.set(o,k,old)
  }
  assert.deepEqual(f.events,[]);assert.deepEqual(f.calls,[]);assert(!existsSync(join(f.dir,'build')))
})

test('重开错误副本、内层缺铜、详细 DRC 不通过或仍有飞线，禁止开始导出',async t=>{
  for(const fault of ['wrong','copper','detailed','rat']){
    const f=await fixture(t);f.state.fault=fault
    if(fault==='wrong')f.owner.uuid='wrong'
    if(fault==='copper')f.poured[0].pourFills=[]
    assert(!(await f.run()).ok,fault);assert.deepEqual(f.calls,[]);assert.deepEqual(f.writes(),[])
  }
})

test('四层制造中换板、叠层变化立即停止，末次 DRC 或掩膜不匹配不得发布',async t=>{
  for(const fault of ['switch','stack','drift','mask']){
    const f=await fixture(t);f.stateFab.fault=fault
    assert(!(await f.run()).ok,fault);assert(!existsSync(f.output),fault);assert.deepEqual(f.writes(),[])
    assert.equal(f.calls.length,['stack','switch'].includes(fault)?1:3,fault)
  }
})

test('四层制造沿用真实封装的开口、钻孔、BOM 和贴片复核，禁止缺内层',async t=>{
  for(const fault of [inner,'Layer.GTS','Drill_PTH_Through_Via.DRL','bom','pick']){
    const f=await fixture(t)
    if(fault==='bom')delete f.data.bom['xl/sharedStrings.xml']
    else if(fault==='pick')f.data.pick=f.data.pick.replace('PKG','other')
    else delete f.data.gerber[fault]
    assert(!(await f.run()).ok,fault);assert.deepEqual(f.calls,['gerber','bom','pickplace']);assert(!existsSync(f.output))
    assert(!f.events.includes('pcb-fabrication'));assert.deepEqual(f.writes(),[])
  }
})

test('四层成功回执独立离线重算，同步篡改摘要与内层或伪造重开、回流、尺寸均拒绝',async t=>{
  const f=await fixture(t),r=await f.run();assert(r.ok,JSON.stringify(r))
  const proof=r.value,verify=()=>verifyStackFabrication(f.target,f.board,f.dir,JSON.parse(JSON.stringify(proof)))
  assert.equal(proof.reopened.sessionId,'fab');assert.match(proof.stackSha256,/^[a-f0-9]{64}$/)
  assert.deepEqual(proof.layers,[1,15,16,2]);assert.equal(proof.drills,4);assert.deepEqual(proof.report,f.board.report)
  assert.deepEqual(f.calls,['gerber','bom','pickplace']);assert.deepEqual(f.writes(),[])
  assert(f.events.filter(s=>s==='detailed').length>=2);assert.equal(f.events.at(-1),'pcb-fabrication')
  f.events.length=0;assert.deepEqual(await verify(),r)
  const gerber=proof.files.find(file=>file.kind==='gerber')!
  for(const [o,k,v] of [[proof.reopened,'sessionId','route'],[proof.reopened,'phys',[]],[proof.report,'planes',[]],
    [proof,'stackSha256','0'.repeat(64)],[gerber,'bytes',1],[gerber,'path','other'],[f.board,'ratlines',1]] as const){
    const old=Reflect.get(o,k);Reflect.set(o,k,v);assert(!(await verify()).ok,k);Reflect.set(o,k,old)
  }
  assert.deepEqual(readFileSync(gerber.path),zip(f.data.gerber))
  delete f.data.gerber[inner]
  const b=zip(f.data.gerber);writeFileSync(gerber.path,b)
  gerber.bytes=b.length;gerber.sha256=createHash('sha256').update(b).digest('hex')
  assert(!(await verify()).ok);assert.deepEqual(f.events,[])
})

test('独占保存重开整板，回调替换整板回执或复用旧文件时不得交付',async t=>{
  for(const fault of ['existing','replace']){
    const f=await fixture(t),path=join(f.dir,'stack-route-reopened.json')
    if(fault==='existing')writeFileSync(path,'{}')
    const r=await exportStackFabrication(f.target,f.board,f.dir,{...f.io,onReopened:actual=>{
      assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),actual)
      writeFileSync(path,JSON.stringify({...actual,ratlines:1}))
    }})
    assert(!r.ok,fault);assert(!existsSync(f.output));assert.deepEqual(f.writes(),[])
    if(fault==='existing'){assert.deepEqual(f.calls,[]);assert.equal(readFileSync(path,'utf8'),'{}')}
    else assert.equal(JSON.parse(readFileSync(path,'utf8')).ratlines,1)
  }
})

test('重开原始读回缺失、错板、检查项与内层实填被改，即使同步重算摘要也不认可',async t=>{
  const f=await fixture(t),r=await f.run();assert(r.ok,JSON.stringify(r))
  const path=join(f.dir,'stack-route-reopened.json'),raw=readFileSync(path,'utf8')
  assert.equal(r.value.reopenedSha256,createHash('sha256').update(raw).digest('hex'))
  for(const key of ['raw','reading','report','observed','drc','complete','ratlines','plane','pcb','switched','ids','signals']){
    const current=JSON.parse(raw)
    if(key==='plane')current.raw.observation.poured[0].fills=[]
    else if(key==='pcb')current.reading.pcbUuid='other'
    else if(key==='switched')current.reading.sessionId='other'
    else if(key==='signals')current.signalEvidence=null
    else Reflect.deleteProperty(current,key)
    const bytes=JSON.stringify(current)
    writeFileSync(path,bytes)
    const expected={...r.value,reopenedSha256:createHash('sha256').update(bytes).digest('hex')}
    const result=await verifyStackFabrication(f.target,f.board,f.dir,expected)
    assert(!result.ok,key)
    if(key==='signals')assert.equal(result.issues[0].path,'/stack/fab/signals')
  }
  rmSync(path);assert(!(await verifyStackFabrication(f.target,f.board,f.dir,r.value)).ok)
})
