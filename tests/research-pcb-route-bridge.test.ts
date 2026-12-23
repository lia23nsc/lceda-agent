import assert from 'node:assert/strict'
import test from 'node:test'
import {routeArea,verifyRoutes,type RouteInput,type Trace} from '../src/agents/research/pcb-route-check.ts'
import {bridgeReturns} from '../src/agents/research/pcb-route-bridge.ts'
import {planStitches} from '../src/agents/research/pcb-stitch.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'

function crossing(junction?:'branch'|'pad'|'via'){
  const part=(ref:string,x:number,y:number,net:string,through=false,paired=false):PcbPart=>({ref,id:ref,x,y,rotation:0,layer:1,footprintUuid:'f'+ref,
    bbox:{minX:x-14,minY:y-14,maxX:x+14,maxY:y+(paired?64:14)},
    pads:(paired?[net,'RET']:[net]).map((name,i)=>({number:String(i+1),id:ref+'p'+i,net:name,x,y:y+i*50,w:20,h:20,rotation:0,
      layer:through?12:1,shape:'RECT',hole:through?10:null,plated:through}))})
  const offset=junction==='pad'?95:0
  const parts=[part('IC',320,395,'SUP',false,true),part('C',390,395,'SUP',false,true),part('P',55,125,'SUP',true),
    part('Q',250,395,'SUP',true),part('A',135,290-offset,'DATA'),part('B',395,150-offset,'DATA')]
  if(junction)parts.push(part('J',100,junction==='pad'?125:50,'SUP',junction!=='via'))
  const input:RouteInput={placement:{snapshot:{parts,projectId:'p',schematicUuid:'s',pcbUuid:'b',unit:'mil',
    layers:{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null}},moves:[],ports:[],keepouts:[],thermal:[],checks:[],
    capacitors:[{supply:'SUP',ground:'RET',powerPins:['IC.1','C.1'],returnPins:['IC.2','C.2'],maxMm:4}]},
    board:{minX:0,minY:0,maxX:500,maxY:520,marginMil:20,gapMil:8,maxBypassMm:4,minThermalMm:10},
    rules:{signalMil:7,powerMil:10,groundMil:12,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:12,viaDiameterMil:24}}
  const area=routeArea(input)
  const run=(net:string,layer:Trace['layer'],pts:number[][])=>pts.slice(1).map(([x2,y2],j)=>({net,layer,width:area.width(net),
    x1:pts[j][0],y1:pts[j][1],x2,y2}))
  const lines=[...run('SUP',1,[[250,395],[320,395],[390,395]]),...run('RET',1,[[320,445],[390,445]]),
    ...run('SUP',2,junction==='pad'?[[55,125],[100,125],[390,125],[390,395],[250,395]]:[[55,125],[100,125],[250,275],[250,395]]),
    ...run('DATA',1,[[135,290-offset],[190,290-offset],[330,150-offset],[395,150-offset]])]
  if(junction==='branch'||junction==='via')lines.push(...run('SUP',junction==='via'?1:2,[[100,125],[100,50]]))
  const vias=junction==='via'?[{net:'SUP',x:100,y:125,diameter:24,hole:12}]:[]
  const old=verifyRoutes(input,{lines,vias});assert(old.ok)
  return {input,area,old:old.value}
}

const policy={minNeckMil:6,maxReturnMil:80,maxDetourMil:80}
test('电源横切信号回流时局部换层，保持原信号、去耦和直出，并可补回流孔',()=>{
  const {input,area,old}=crossing(),before=structuredClone(old)
  const next=bridgeReturns(input,area,old,policy)
  assert.equal(next.vias.length,2)
  assert(next.vias.every(v=>v.net==='SUP'))
  assert.deepEqual(next.lines.filter(l=>l.net!=='SUP'),old.lines.filter(l=>l.net!=='SUP'))
  assert.deepEqual(next.loops,old.loops);assert.deepEqual(old,before)
  assert.equal(next.exits.unknown+next.exits.diagonal.length,0)
  assert(verifyRoutes(input,next).ok&&planStitches(input,next,policy).ok)
})

test('无绕行预算、绕行预算不足或禁止重布电源时不得插入电源桥',()=>{
  const {input,area,old}=crossing()
  for(const maxDetourMil of [undefined,0,12])assert.deepEqual(bridgeReturns(input,area,old,{...policy,maxDetourMil}),old)
  input.repair={prior:old,nets:['DATA']}
  assert.deepEqual(bridgeReturns(input,area,old,policy),old)
})

test('电源桥两端与反向原线共线时仅合并新增直通点，保留其他分段',()=>{
  const {input,area,old}=crossing(),line=old.lines[3]
  old.lines.splice(3,1,{...line,x2:75},{...line,x1:100,x2:75})
  assert(verifyRoutes(input,old).ok)
  const before=structuredClone(old),next=bridgeReturns(input,area,old,policy)
  assert.equal(next.vias.length,2)
  const points=next.lines.filter(l=>l.layer===2).flatMap(l=>[[l.x1,l.y1],[l.x2,l.y2]])
  assert(!points.some(([x,y])=>x===100&&y===125||x===250&&y===275))
  assert.equal(points.filter(([x,y])=>x===75&&y===125).length,2)
  assert.deepEqual(old,before);assert(verifyRoutes(input,next).ok)
})

test('电源桥直通点遇分支、通孔焊盘或过孔必须保留',()=>{
  for(const junction of ['branch','pad','via'] as const){
    const {input,area,old}=crossing(junction),next=bridgeReturns(input,area,old,policy)
    assert.equal(next.vias.length,old.vias.length+2,junction)
    const ends=next.lines.filter(l=>l.layer===2&&(l.x1===100&&l.y1===125||l.x2===100&&l.y2===125))
    assert.equal(ends.length,junction==='branch'?3:2,junction);assert(verifyRoutes(input,next).ok)
  }
})
