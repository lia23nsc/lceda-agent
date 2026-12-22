import assert from 'node:assert/strict'
import test from 'node:test'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import type {Datum,EvidenceKind} from '../src/agents/research/fact.ts'
import type {LibraryMatch} from '../src/agents/research/library-match.ts'
import {checkPowerDesign,type PowerReview} from '../src/agents/research/power-design.ts'
import {checkPowerTree,type PowerTree} from '../src/agents/research/power-tree.ts'

const rail='P3V3',gnd='GND'
const d=<T>(value:T,id='spec'):Datum<T>=>({fact:{source:id==='bench'?'user':'rule',value},evidenceIds:[id]})
const conn=(ref:string)=>({ref,rail,pin:d(['1']),groundPin:d(['2'])})
const limits={minMv:d(3000),maxMv:d(3600),bypassNf:d(100)}

function fixture(){
  const tree:PowerTree={ambientC:d(35,'bench'),pins:{},regulators:[],
    sources:[{...conn('J1'),minMv:d(3200,'bench'),maxMv:d(3400,'bench'),limitMa:d(35,'bench')}],
    loads:[{...conn('U1'),...limits,pin:d(['1','3']),groundPin:d(['2','4']),loadMa:d(25,'bench'),
      count:d(2),parallel:[{count:d(1),bypassNf:d(2200)}]},
    {...conn('U2'),...limits,loadMa:d(5),count:d(1)}],
    caps:[100,100,2200,100].map((nf,i)=>({...conn('C'+(i+1)),nf:d(nf),ratedMv:d(6300)}))}
  const index=new Map<string,EvidenceKind>([['spec','manufacturer'],['bench','user']])
  const library=new Map<string,LibraryMatch>(),candidates:Candidate[]=[],parts=[]
  const all:[string,string[],string[]][]=[['J1',['1','2'],[rail,gnd]],['J2',['1','2','3'],[gnd,'DAT',rail]],
    ['U1',['VDD','VSS','VDD2','VSS2','IO','BOOT','CFG'],[rail,gnd,rail,gnd,'DAT','MODE',gnd]],
    ['U2',['VIN','GND','D'],[rail,gnd,'DAT']],['R1',['1','2'],[rail,'DAT']],['R2',['1','2'],[gnd,'MODE']]]
  for(const c of tree.caps)all.push([c.ref,['1','2'],[rail,gnd]])
  for(const [ref,labels,nets] of all){
    const source='doc'+ref,id='K'+(candidates.length+1),identity={manufacturer:'test',mpn:'TEST'+ref,package:'demo'}
    const pins=labels.map((name,i)=>({number:String(i+1),name}))
    library.set(ref,{...identity,libraryUuid:'system',deviceUuid:'dev'+ref,symbolUuid:'s'+ref,footprintUuid:'f'+ref,
      lcsc:'C100'+id.slice(1),pads:pins.length,pins})
    candidates.push({id,source,identity,query:identity.mpn,purpose:'实验',pins:pins.map(({number,name})=>({number,
      label:name,policy:'connect',role:'passive',evidenceIds:[source]}))})
    index.set(source,'manufacturer')
    parts.push({ref,spec:id,pins:Object.fromEntries(nets.map((n,i)=>[i+1,n]))})
    if(!['J2','R1','R2'].includes(ref))nets.slice(0,ref==='U1'?4:2).forEach((net,i)=>tree.pins[ref+'.'+(i+1)]=net)
  }
  const compiled=compileProposal({parts},{candidates,check:()=>({ok:true,value:true,warnings:[]})})
  assert(compiled.ok)
  const design={compiled:compiled.value,library}
  const bind=(ref:string)=>({source:'doc'+ref,deviceUuid:'dev'+ref})
  const reviewed:PowerReview[]=[]
  for(const group of ['sources','loads','caps'] as const)for(const row of tree[group]){
    reviewed.push({...bind(row.ref),group,row:structuredClone(row),...(row.ref==='U1'?{grounded:{7:d(0.1)}}:{})} as PowerReview)
  }
  for(const [ref,tie,signal] of [['R1','up','DAT'],['R2','down','MODE']] as const){
    Object.assign(library.get(ref)!,{rating:{kind:'resistor',source:'library',description:'fixture',ohm:10000,tolerancePct:5,ratedMw:50,ratedMv:5000}})
    reviewed.push({...bind(ref),group:'pulls',row:{ref,tie,signal,rail,pin:'1',signalPin:'2',ohm:d(10000),tolerancePct:d(5),ratedMw:d(50)}})
  }
  reviewed.push({...bind('J2'),group:'ports',row:{ref:'J2',rail,pin:['3'],groundPin:['1'],loadMa:d(1,'bench')}})
  return {tree,index,design,reviewed}
}

type Example=ReturnType<typeof fixture>
const mutation=(change:(x:Example)=>void)=>{
  const x=fixture();change(x)
  const r=checkPowerDesign(x)
  assert(!r.ok&&!('value' in r),String(change))
}

test('树内自洽仍须核对实物脚号、实际网络、额定条件和器件来源',()=>{
  const changes:((x:Example)=>void)[]=[
    x=>x.tree.loads[0].loadMa=d(1,'bench'),x=>x.tree.sources[0].limitMa=d(1000,'bench'),
    x=>x.tree.caps[1].ratedMv=d(50000),x=>x.reviewed.pop(),
    x=>x.reviewed[1].deviceUuid='elsewhere',x=>x.reviewed[1].source='docU2',
    x=>x.index.delete('docU1'),x=>x.design.library.get('U1')!.pins[3].name='changed',
    x=>x.design.compiled.mapping.get('U1')!.pins[2].evidenceIds=[],x=>x.design.library.get('J1')!.libraryUuid='project',
    x=>x.reviewed.push(x.reviewed[2]),x=>delete x.reviewed[1].grounded
  ]
  changes.forEach(mutation)
  const x=fixture()
  x.tree.loads[0].pin=d(['1']);delete x.tree.pins['U1.3']
  Object.assign(x.reviewed[1].row,structuredClone(x.tree.loads[0]))
  assert(checkPowerTree(x.tree,x.index).ok)
  assert(!checkPowerDesign(x).ok)
})

test('供电脚误接即使同步改写编译结果也不能通过',()=>{
  for(const [ref,pin] of [['U1','3'],['U2','2'],['C2','1'],['J2','1'],['R1','1'],['U1','7']])mutation(x=>{
    const {parts,wiring}=x.design.compiled,key=ref+'.'+pin
    const net=wiring.nets.find(n=>n.pins.includes(key))!
    net.pins.splice(net.pins.indexOf(key),1)
    wiring.nets.find(n=>n.name==='DAT')!.pins.push(key)
    parts.find(p=>p.ref===ref)!.pins[pin]='DAT'
  })
})

test('拒绝电阻过载、倒接、额定证据缺失和忽略并联支路造成的输入过流',()=>{
  for(const fields of [{ratedMw:d(1)},{ohm:d(10000,'bench')},{signal:'OTHER'},{tie:'down'},
    {tolerancePct:d(100)},{pin:'2'},{rail:'OTHER'}])mutation(x=>Object.assign(x.reviewed[7].row,fields))
  mutation(x=>Object.assign(x.reviewed.at(-1)!.row,{pin:['2']}))
  mutation(x=>Object.assign(x.design.library.get('C1')!,{rating:{kind:'bypass',source:'library',description:'test',nf:47,ratedMv:6300}}))
  mutation(x=>Object.assign(x.design.library.get('J1')!,{rating:{kind:'header',source:'library',description:'test',count:2,ratedMv:5000,ratedMa:5}}))
  mutation(x=>{x.tree.sources[0].limitMa=d(31,'bench');Object.assign(x.reviewed[0].row,structuredClone(x.tree.sources[0]))})
})

test('有电流依据但排针缺少耐压记录时保留复核警告',()=>{
  const x=fixture()
  Object.assign(x.design.library.get('J1')!,{rating:{kind:'header',source:'library',description:'test',count:2,ratedMv:null,ratedMa:50}})
  const r=checkPowerDesign(x)
  assert(r.ok)
  assert.deepEqual(r.warnings.map(i=>i.path),['/reviewed/J1'])
})

test('上拉和下拉均以实物电阻评级核实声明，禁止缺额定证据、冲突或耐压不足',()=>{
  for(const ref of ['R1','R2']){
    const set=(x:Example,fields:object)=>Object.assign((x.design.library.get(ref)! as LibraryMatch & {rating:object}).rating,fields)
    mutation(x=>Object.assign(x.design.library.get(ref)!,{rating:undefined}))
    for(const fields of [{ohm:9999},{tolerancePct:2},{ratedMw:25},{ratedMv:3399},{ratedMv:undefined},
      {kind:'header'},{description:''},{source:'user'}])mutation(x=>set(x,fields))
    const x=fixture();set(x,{ratedMv:null})
    const r=checkPowerDesign(x)
    assert(r.ok)
    assert.deepEqual(r.warnings.map(w=>w.path),['/reviewed/'+ref])
    // 1.156 mW nominally, 1.217 mW at the negative tolerance limit.
    set(x,{ratedMv:3400,ratedMw:1.2})
    Object.assign(x.reviewed.find(item=>item.row.ref===ref)!.row,{ratedMw:d(1.2)})
    const overload=checkPowerDesign(x)
    assert(!overload.ok&&overload.issues[0].code==='ELECTRICAL'&&overload.issues[0].path===`/reviewed/${ref}/ratedMw`)
  }
})

test('外供同域采集板逐脚核对，主控计流一次，支路按最大电压和最小电阻计算',()=>{
  const x=fixture(),before=structuredClone(x),r=checkPowerDesign(x)
  assert.deepEqual(x,before)
  assert(r.ok,JSON.stringify(r))
  const {loads,rails,caps,branches}=r.value
  assert.equal(loads.length,2)
  assert.equal(loads[0].lowerHeadroomMv,200)
  assert.equal(loads[0].upperHeadroomMv,200)
  assert.equal(caps.length,4)
  assert.equal(branches.length,4)
  const expected=25+5+0.1+1+2*3400/9500
  assert(Math.abs(rails[0].loadMa-expected)<1e-8)
  assert(Math.abs(rails[0].remainingMa-(35-expected))<1e-8)
})
