import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {analyzeLayers} from '../src/lceda/pcb-layers.ts'
import {planPair,planStackPair,verifyStackPair,type PairInput} from '../src/agents/research/pcb-pair-route.ts'
import type {StackPairInput,StackPairRule,PairReview} from '../src/agents/research/pcb-stack-pair.ts'
import {verifyStackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import {digestPlan} from '../src/agents/research/run.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

// Synthetic terminals follow the two-layer coupon. The reference terminal is now a plated through pad.
function coupon(n:4|6|8=6,layer:1|2=1,rise=0){
  const {seed}=seedFixture(n),{projectId,pcbUuid,schematicUuid}=seed.target
  const reading={...structuredClone(seed.reopened),sessionId:'coupon'}
  const r:StackPairRule={pcbUuid,name:'PAIR',positive:{net:'PAIR_P',from:'T1.1',to:'T3.3'},negative:{net:'PAIR_N',from:'T2.2',to:'T4.4'},
    widthMil:8,gapMil:22,gapToleranceMil:0.05,maxSkewMil:0.1,maxUncoupledMil:25,maxLengthMil:530,layer,referenceNet:'GND',anchor:'T5.5',impedance:null}
  const pair={name:r.name,positiveNet:r.positive.net,negativeNet:r.negative.net}
  const parts=[[160,-210],[160,-240],[640,-210-rise],[640,-240-rise],[120,-420]].map(([x,y],i)=>{
    const h=i===4?16:8,number=String(i+1),ref='T'+number,net=i===4?'GND':i%2?pair.negativeNet:pair.positiveNet
    return {ref,id:ref,x,y,rotation:0,layer,footprintUuid:'terminal',bbox:{minX:x-h,minY:y-h,maxX:x+h,maxY:y+h},
      pads:[{id:ref+'p',number,net,x,y,w:h*2,h:h*2,rotation:0,layer:i===4?12 as const:layer,shape:'RECT' as const,plated:i===4,hole:i===4?16:null}]}
  })
  const index=new Map<string,'derived'|'manufacturer'>([['dimensions','derived']])
  const input:StackPairInput={seed,reading,pairs:[pair],index,gridMil:0.1,rule:{fact:{source:'rule',value:r},evidenceIds:['dimensions']},
    snapshot:{projectId,pcbUuid,schematicUuid,unit:'mil',layers:analyzeLayers(reading.stack),parts},
    plane:{pcbUuid,layer:layer===1?15:n+12,net:'GND',fill:{id:'fill',fill:true,lineWidth:0.2,path:[[50,-50,'L',750,-50,750,-550,50,-550,50,-50]]}}}
  return {input,r,index,pair,parts,reading}
}

test('四、六、八层顶底直线与同步 45° 折线按物理邻层整段复核，不能由双层入口放行',()=>{
  for(const n of [4,6,8] as const)for(const layer of [1,2] as const)for(const rise of [0,120]){
    const {input}=coupon(n,layer,rise),p=planStackPair(input);assert(p.ok)
    assert(!planPair(input as PairInput).ok)
    assert.equal(p.value.lines.length,rise?6:2)
    const read=verifyStackPair(input,p.value);assert(read.ok)
    const {referenceId,lengthMil,skewMil,impedance,designEvidence,finishedBoard}=read.value
    assert.equal(referenceId,layer===1?15:n+12)
    assert(lengthMil.every(l=>Math.abs(l-480-rise*(Math.SQRT2-1))<1e-7)&&skewMil<1e-7)
    assert.deepEqual([impedance,designEvidence,finishedBoard],['UNVERIFIED',null,'UNVERIFIED'])
  }
})

test('叠层漂移、跨板、极性、未审批、外面贴片假接地、细孔环、铜槽和非邻层地全部拒绝',()=>{
  for(const fault of ['order','thickness','board','identity','pairs','derived','anchor','ring','island','slot','ground','side','extra']){
    const {input,reading,pair,parts}=coupon(8,2,120),p=planStackPair(input);assert(p.ok)
    if(fault==='order')input.snapshot.layers.copperOrder!.reverse()
    if(fault==='thickness')reading.phys[1]=reading.phys[2]
    if(fault==='board')input.snapshot.projectId='0'.repeat(32)
    if(fault==='identity')reading.pcbUuid='0'.repeat(16)
    if(fault==='pairs')pair.negativeNet=pair.positiveNet
    if(fault==='derived')input.index=new Map([['dimensions','library']])
    if(fault==='anchor')Object.assign(parts[4].pads[0],{layer:2,plated:false,hole:null})
    if(fault==='ring')parts[4].pads[0].hole=22
    if(fault==='island')input.plane.fill.path.push([95,-390,'L',95,-450,150,-450,150,-390,95,-390])
    if(fault==='slot')input.plane.fill.path.push([392,-263,'L',392,-288,408,-288,408,-263,392,-263])
    if(fault==='ground')input.plane.net='VCC'
    if(fault==='side')input.plane.layer=15
    if(fault==='extra')parts.push({...structuredClone(parts[4]),id:'T6',ref:'T6',pads:[{...parts[4].pads[0],id:'extra'}]})
    assert(!planStackPair(input).ok,fault);assert(!verifyStackPair(input,p.value).ok,fault)
  }
})

test('每条线按真实折线长度核算，偏斜和未耦合上限独立；板厂及同层焊盘间距不随差分公差放松',()=>{
  for(const fault of ['length','skew','uncoupled','gap','clearance','width','layer']){
    const {input,r,parts}=coupon(6,1,120),p=planStackPair(input);assert(p.ok)
    if(fault==='length')r.maxLengthMil=529
    if(fault==='skew'){parts[2].pads[0].x-=0.2;parts[2].bbox.minX--;p.value.lines[2].x2-=0.2}
    if(fault==='uncoupled')r.maxUncoupledMil=24
    if(fault==='gap')r.gapToleranceMil=0.01
    if(fault==='clearance')for(const a of parts.slice(0,2)){a.pads[0].h=26;a.bbox.minY-=5;a.bbox.maxY+=5}
    if(fault==='width'){r.widthMil=6;r.gapMil=24;for(const l of p.value.lines)l.width=6}
    if(fault==='layer')p.value.lines[1].layer=2
    const read=verifyStackPair(input,p.value);assert(!read.ok,fault)
    if(fault==='length'||fault==='skew'||fault==='uncoupled')assert(read.issues[0].path.endsWith('/'+fault))
    if(fault!=='layer')assert(!planStackPair(input).ok,fault)
  }
})

// Stand-in for operator-approved documents, never an impedance recommendation or production evidence.
function reviewed(){
  const f=coupon(6,2,120),{input,index,r}=f,stack=verifyStackSeed(input.seed);assert(stack.ok)
  const document=Buffer.from('fixture only: vendor differential design report'),documentSha256=createHash('sha256').update(document).digest('hex')
  const stackSha256=digestPlan({plan:stack.value.plan,stackup:input.reading.stack.stackup})
  const review:PairReview={document,nowMs:2000,record:{kind:'JLCPCB_DIFFERENTIAL',documentSha256,issuedMs:1000,expiresMs:3000,
    stackSha256,layer:r.layer,referenceId:18,widthMil:8,gapMil:22,gapToleranceMil:0.05,targetOhm:100,toleranceOhm:8}}
  const freeze=()=>{
    const reviewSha256=digestPlan(review.record);index.set(reviewSha256,'derived');index.set(documentSha256,'manufacturer')
    r.impedance={targetOhm:100,toleranceOhm:10,reviewSha256}
  }
  freeze();return {...f,review,freeze}
}

test('仅认可独立批准且未过期的同截面差分设计资料，不能宣称成品阻抗已通过',()=>{
  const {input,review}=reviewed(),p=planStackPair(input,review);assert(p.ok)
  const read=verifyStackPair(input,p.value,review);assert(read.ok)
  assert.equal(read.value.designEvidence?.documentSha256,review.record.documentSha256)
  assert.equal(read.value.impedance,'UNVERIFIED');assert.equal(read.value.finishedBoard,'UNVERIFIED')
  assert(!planStackPair(input).ok);assert(!verifyStackPair(input,p.value).ok)
})

test('报告原文、审核摘要、来源、有效期、工艺、参考层、线宽、允许间距、目标与容差逐项匹配',()=>{
  for(const fault of ['raw','approval','source','expiry','future','kind','stack','side','ref','width','gap','range','target','tolerance','tdr']){
    const {input,review,freeze,index}=reviewed(),p=planStackPair(input,review);assert(p.ok)
    const q=review.record
    if(fault==='raw')review.document[0]++
    if(fault==='expiry')review.nowMs=q.expiresMs
    if(fault==='future')review.nowMs=q.issuedMs-1
    if(fault==='kind')Object.assign(q,{kind:'SINGLE_ENDED'})
    if(fault==='stack')q.stackSha256='1'.repeat(64)
    if(fault==='side')q.layer=1
    if(fault==='ref')q.referenceId=15
    if(fault==='width')q.widthMil=7
    if(fault==='gap')q.gapMil=23
    if(fault==='range')q.gapToleranceMil=0.01
    if(fault==='target')q.targetOhm=90
    if(fault==='tolerance')q.toleranceOhm=11
    if(fault==='tdr')Object.assign(q,{tdr:true})
    freeze()
    if(fault==='approval')q.expiresMs++
    if(fault==='source')index.set(q.documentSha256,'derived')
    const read=verifyStackPair(input,p.value,review);assert(!read.ok&&read.issues[0].code==='DIFFERENTIAL_IMPEDANCE',fault)
    assert(!planStackPair(input,review).ok,fault)
  }
})
