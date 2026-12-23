import assert from 'node:assert/strict'
import test from 'node:test'
import {freeVia,routeArea} from '../src/agents/research/pcb-route-check.ts'
import {planStitches,verifyStitchCopper,verifyStitches} from '../src/agents/research/pcb-stitch.ts'
import type {PourObservation} from '../src/agents/research/pcb-pour.ts'
import {pieces} from '../src/agents/research/pcb-pour-geometry.ts'
import {pourFixture,rect} from './research-pcb-pour-fixture.ts'

const policy={minNeckMil:6,maxReturnMil:80}
async function sample(){
  const {board:{placed,rules,route}}=await pourFixture()
  const input={placement:placed.placement,board:placed.request.board,rules}
  const poured:PourObservation['poured']=([1,2] as const).map(layer=>({id:'p'+layer,parent:'g'+layer,layer,
    fills:[{id:'f'+layer,fill:true,lineWidth:0,path:[rect(30,-365,111,-205)]}]}))
  return {input,route,poured}
}

test('没有可用落点、孔环不足、约束或原布线失实时禁止补孔',async()=>{
  const {input,route}=await sample()
  for(const maxReturnMil of [NaN,Infinity,-1,29.99])assert(!planStitches(input,route,{...policy,maxReturnMil}).ok)
  for(const minNeckMil of [NaN,0,6.01])assert(!planStitches(input,route,{...policy,minNeckMil}).ok)
  const forged=structuredClone(route);forged.loops[0].powerMm=0
  assert(!planStitches(input,forged,policy).ok)
  route.lines[0].x1++
  assert(!planStitches(input,route,policy).ok)
})

test('补孔只给出候选，避让包括地线在内的全部走线，原孔和铜线保持不变',async()=>{
  const {input,route,poured}=await sample(),prior=structuredClone(route)
  const plan=planStitches(input,route,policy);assert(plan.ok)
  assert.deepEqual(plan,planStitches(input,route,policy));assert.deepEqual(route,prior)
  assert.equal(plan.value.net,'GND');assert.equal(plan.value.added.length,1)
  const [via]=plan.value.added
  assert.equal(via.net,'GND');assert(freeVia(routeArea(input),route,{...via,net:''}))
  assert.deepEqual(plan.value.returns,[{via:0,distanceMil:30}])
  assert(!verifyStitches(input,route,policy,[via]).ok)
  assert.deepEqual(verifyStitches(input,route,policy,[via],poured),plan)
  for(const observed of [[],[via,via],[{...via,net:'VCC'}],[{...via,x:via.x+0.01}],[{...via,diameter:25}],
    [{...via,hole:10}],[{...via,x:125,y:-285}]])assert(!verifyStitches(input,route,policy,observed,poured).ok)
})

test('允许实填 ID 等于自身铺铜区域 ID，跨层冒用及填充 ID 冲突仍拒绝',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  for(const p of poured)p.id=p.parent
  const verify=(actual:typeof poured)=>verifyStitches(input,route,policy,plan.value.added,actual)
  assert.deepEqual(verify(poured),plan)
  for(const edit of [(p:typeof poured)=>p[0].id=p[1].parent,(p:typeof poured)=>p[0].fills[0].id=p[0].parent,
    (p:typeof poured)=>p[0].fills[0].id=p[1].id,(p:typeof poured)=>p[0].fills[0].id=p[1].fills[0].id]){
    const changed=structuredClone(poured);edit(changed);assert(!verify(changed).ok)
  }
})

test('单面、缺件、孔内伪接、窄颈和仅由补孔互连的浮铜均无法证明接地',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  const [via]=plan.value.added,{x,y}=via
  const bad=(edit:(o:typeof poured)=>void)=>{
    const actual=structuredClone(poured);edit(actual)
    assert(!verifyStitches(input,route,policy,[via],actual).ok)
  }
  bad(o=>o.pop());bad(o=>o[1].layer=1);bad(o=>o[1].parent=o[0].parent)
  bad(o=>o[1].fills=[]);bad(o=>o[1].fills[0].id=o[0].fills[0].id)
  bad(o=>o[1].fills[0].path=[rect(30,-360,111,-295)])
  bad(o=>o[1].fills.push({id:'extra',fill:false,lineWidth:2,path:[[x,y,'L',100,-325]]}))
  bad(o=>o.forEach(p=>p.fills[0].path=[rect(x-4,y-4,x+4,y+4)]))
  bad(o=>o.forEach(p=>p.fills[0].path=[rect(30,-270,111,-205)]))
  bad(o=>o.forEach(p=>{
    p.fills[0].path=[rect(30,-270,111,-205)]
    p.fills.push({id:'island'+p.layer,fill:true,lineWidth:0,path:[rect(30,-360,111,-295)]})
  }))
})

test('已有接地通孔覆盖时复用，仍需双面实填和孔环接触',async()=>{
  const {input,route,poured}=await sample(),limits={...policy,maxReturnMil:90}
  const plan=planStitches(input,route,limits);assert(plan.ok);assert.deepEqual(plan.value.added,[])
  assert.deepEqual(verifyStitches(input,route,limits,[],poured),plan)
  poured[0].fills[0].path=[rect(30,-270,111,-205)]
  assert(!verifyStitches(input,route,limits,[],poured).ok)
})

test('短弧铜块在地线两采样点间接通时要核对足宽交叠，外切与窄颈均不可作证',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  const check=(x:number,r:number)=>{
    const actual=structuredClone(poured)
    actual[0].fills.push({id:'arc',fill:true,lineWidth:0,path:[[x-r,-210,'ARC',180,x+r,-210,'ARC',180,x-r,-210]]})
    return verifyStitches(input,route,policy,plan.value.added,actual)
  }
  assert(!check(205,4).ok)
  assert(!check(195,2.999).ok)
  assert.deepEqual(check(195,4),plan)
})

test('地线边缘可见完整铜颈，异层、外切、窄颈和钻孔内接触均拒绝',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  const check=(x:number,y:number,face=1)=>{
    const actual=structuredClone(poured)
    actual[face-1].fills.push({id:'edge',fill:true,lineWidth:0,path:[[x-4,y,'ARC',180,x+4,y,'ARC',180,x-4,y]]})
    return verifyStitches(input,route,policy,plan.value.added,actual)
  }
  // A 12 mil trace at x=195 overlaps the 8 mil disc by 6 mil at x=199.
  assert(!check(205,-210).ok)
  assert(!check(199.001,-210).ok)
  assert(!check(199,-210,2).ok)
  assert(!check(129,-321).ok)
  assert.deepEqual(check(199,-210),plan)
  assert.deepEqual(check(191,-210),plan)
  assert.deepEqual(check(180+2.8,-270-2.8),plan)
  assert(!check(180+2.85,-270-2.85).ok)
})

test('通过补孔接至另一面已接地实填可通过，附带的独立孤岛和孔环脱离不可通过',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  const {added}=plan.value
  poured[0].fills[0].path=[rect(30,-265,111,-205)]
  assert.deepEqual(verifyStitches(input,route,policy,added,poured),plan)
  poured[0].fills.push({id:'x',fill:true,lineWidth:0,path:[rect(20,-150,130,-100)]})
  assert(!verifyStitches(input,route,policy,added,poured).ok)
  poured[0].fills.pop();poured[1].fills[0].path=[rect(30,-365,111,-280)]
  assert(!verifyStitches(input,route,policy,added,poured).ok)
})

test('已核准的实测铜面按原孔和补孔顺序返回索引，通孔焊盘返回身份',async()=>{
  const {input,route,poured}=await sample(),plan=planStitches(input,route,policy);assert(plan.ok)
  const surfaces=new Map(poured.map(p=>[p.layer,p.fills.flatMap(f=>pieces(f,policy.minNeckMil))]))
  const [via]=plan.value.added
  const links=verifyStitchCopper(input,route,policy,[via],surfaces)
  assert.deepEqual(links,[{via:0,ground:1,distanceMil:30}])
  const existing=verifyStitchCopper(input,route,{...policy,maxReturnMil:90},[],surfaces)
  const pad=input.placement.snapshot.parts.flatMap(p=>p.pads).find(p=>p.net==='GND'&&p.hole)!
  assert.equal(existing[0].ground,pad.id)
  for(const changed of [{net:'VCC'},{hole:10},{diameter:22},{x:125,y:-285}])
    assert.throws(()=>verifyStitchCopper(input,route,policy,[{...via,...changed}],surfaces))
})
