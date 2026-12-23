import {isDeepStrictEqual as same} from 'node:util'
import {auditBoard,type BoardRules} from '../../kernel/layout/board-rules.ts'
import {clusterLayout,sharedNetWeights} from '../../kernel/layout/cluster.ts'
import {analyzeLayers,twoLayerIssue} from '../../lceda/pcb-layers.ts'
import {reject,type Gate} from './fact.ts'
import {verifyStackSeed,type StackSeed} from './pcb-stack-seed.ts'
import {auditPcbPart,type PcbPad,type PcbPart,type PcbSnapshot} from './pcb-transfer.ts'
import {lockDesign,type VerifiedDesign} from './placed.ts'
import {shtDigest} from './review.ts'
import {fourPadLand,type SystemMatch} from './system-library.ts'

type Box=PcbPart['bbox']
type Point={x:number,y:number}
type Edge='left'|'right'|'top'|'bottom'
/** Vertical single-row headers. Increasing pad numbers run down or to the right unless reversed. */
type Port={ref:string,edge:Edge,reverse?:boolean}
export type PlacementInput={design:VerifiedDesign,snapshot:PcbSnapshot,modules?:{id:string,refs:string[]}[],stack?:StackSeed,
  board:Box & {marginMil:number,gapMil:number,maxBypassMm:number,minThermalMm:number},ports?:Port[],sides?:'top'|'prefer-top'}
type Move=Pick<PcbPart,'ref'|'id'|'x'|'y'|'rotation'> & {layer?:1|2}
export type Placement={snapshot:PcbSnapshot,moves:Move[],ports:Port[],keepouts:string[],
  thermal:{sensor:string,source:string,distanceMm:number}[],capacitors:BoardRules['capacitors'],checks:ReturnType<typeof auditBoard>}
const edges:Edge[]=['left','right','top','bottom']
const width=(b:Box)=>b.maxX-b.minX,height=(b:Box)=>b.maxY-b.minY
const center=(b:Box)=>({x:(b.minX+b.maxX)/2,y:(b.minY+b.maxY)/2})
const dist=(a:Point,b:Point)=>Math.hypot(a.x-b.x,a.y-b.y)
const space=(a:Box,b:Box)=>Math.hypot(Math.max(0,a.minX-b.maxX,b.minX-a.maxX),Math.max(0,a.minY-b.maxY,b.minY-a.maxY))
const byRef=(a:PcbPart,b:PcbPart)=>a.ref.localeCompare(b.ref,'en',{numeric:true})
const mm=0.0254
const wrap=(n:number)=>((n%360)+360)%360
const pin=(p:PcbPart,n:string)=>p.pads.find(a=>a.number===n)!
const pair=(a:Point,b:Point)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2})
const positive=(n:number)=>Number.isFinite(n)&&n>0

// SHT4x v7.3 figures 15 and 17. Centre the maximum body on the measured lands, not on the library origin.
export function sensorBody(p:PcbPart){
  const {pads}=p
  const lands=pads.map(a=>({num:a.number,x:a.x,y:a.y,w:a.rotation%180?a.h:a.w,h:a.rotation%180?a.w:a.h}))
  if(!fourPadLand(lands)||new Set(pads.map(a=>a.net)).size!==4||
    pads.some(a=>!a.net||a.layer!==1||a.shape!=='RECT'))throw Error()
  const x=pads.reduce((s,a)=>s+a.x/4,0),y=pads.reduce((s,a)=>s+a.y/4,0),size=1.6/mm
  const ports=lands.map((a,i)=>{
    const vertical=a.h>a.w,offset=vertical?a.y-y:a.x-x
    const short=Math.min(a.w,a.h),long=Math.max(a.w,a.h)
    // Bound the exit by the chord of a fully rounded pad at the worst-case body edge.
    const beyond=pads[i].round===0?0:Math.max(0,size/2-Math.abs(offset)-(long-short)/2)
    const width=2*Math.sqrt((short/2)**2-beyond**2)
    return {net:pads[i].net,x:a.x,y:a.y,vertical,sign:Math.sign(offset),width}
  })
  return {x,y,w:size,h:size,ports,shape:'RECT' as const,layerId:12,num:p.ref,netName:''}
}

// EDA's placement origin may be off-centre. Rotate the absolute pads and origin together about the measured envelope.
function pose(p:PcbPart,q:number,x:number,y:number):PcbPart{
  const a=center(p.bbox),w=(q%2?height:width)(p.bbox)/2,h=(q%2?width:height)(p.bbox)/2
  const move=(z:Point & {rotation:number})=>{
    const u=z.x-a.x,v=z.y-a.y
    return {x:x+[u,-v,-u,v][q],y:y+[v,u,-v,-u][q],rotation:wrap(z.rotation+q*90)}
  }
  return {...p,...move(p),bbox:{minX:x-w,minY:y-h,maxX:x+w,maxY:y+h},pads:p.pads.map(z=>({...z,...move(z)}))}
}

// EasyEDA Pro import convention in KiCad: mirror local Y before applying the board rotation.
function bottomPose(p:PcbPart):PcbPart{
  const mirror=(a:Point & {rotation:number})=>({layer:2 as const,y:p.bbox.minY+p.bbox.maxY-a.y,rotation:wrap(-a.rotation)})
  return {...p,...mirror(p),pads:p.pads.map(a=>({...a,...mirror(a)}))}
}

// Only reviewed chip resistors and signal MLCCs. Power bypass pairs stay on their IC's side.
function reversible(p:PcbPart,d:SystemMatch){
  if(!('rating' in d)||p.pads.length!==2||p.pads.some(a=>a.layer!==1||!a.net)||p.pads[0].net===p.pads[1].net||
    d.pins.some(a=>a.name!==a.number)||Math.max(width(p.bbox),height(p.bbox))*mm>4||Math.min(width(p.bbox),height(p.bbox))*mm>2.5)return false
  const r=d.rating
  if(r.source!=='library'||!r.description?.trim()||/有极性|电解|钽电容|polarized|electrolytic|tantalum/i.test(r.description))return false
  return r.kind==='resistor'?/^R(?:0402|0603|0805|1206)$/.test(d.package)&&positive(r.ohm)&&positive(r.ratedMw):
    r.kind==='bypass'&&/^C(?:0402|0603|0805|1206)$/.test(d.package)&&positive(r.nf)&&positive(r.ratedMv)&&['X5R','X7R','C0G','NP0'].includes(r.dielectric)
}

// Reserve the whole insertion area of through-hole parts and the full body of all-layer keepouts.
function sideRules(sensors:Set<string>,keepouts:string[]){
  const both=(p:PcbPart)=>sensors.has(p.ref)||p.pads.some(a=>a.layer===12||keepouts.includes(p.ref+'.'+a.number))
  const blocks=(p:PcbPart,q:PcbPart)=>p.layer===q.layer||both(p)||both(q)
  const guard=(p:PcbPart)=>{
    if(!sensors.has(p.ref))return p
    const {x,y,w,h}=sensorBody(p),b=p.bbox
    return {...p,bbox:{minX:Math.min(x-w/2,b.minX),maxX:Math.max(x+w/2,b.maxX),
      minY:Math.min(y-h/2,b.minY),maxY:Math.max(y+h/2,b.maxY)}}
  }
  return {blocks,guard}
}

// Pad coordinates are independently rounded to 0.1 mil before and after a move.
// Keep the SDK envelope intact for identity checks, but include any projecting copper in clearances.
const padStep=0.1,poseTolerance=0.04
function envelope(p:PcbPart,planning=false):Box{
  let {minX,minY,maxX,maxY}=p.bbox
  for(const a of p.pads){
    const dx=(a.rotation%180?a.h:a.w)/2+(planning?padStep:0),dy=(a.rotation%180?a.w:a.h)/2+(planning?padStep:0)
    minX=Math.min(minX,a.x-dx);maxX=Math.max(maxX,a.x+dx)
    minY=Math.min(minY,a.y-dy);maxY=Math.max(maxY,a.y+dy)
  }
  const reserve=planning&&Object.values(p.bbox).some(n=>Math.abs(n-Math.round(n))>1e-8)?poseTolerance:0
  return {minX:minX-reserve,minY:minY-reserve,maxX:maxX+reserve,maxY:maxY+reserve}
}

function along(p:PcbPart,port:Port){
  const vertical=port.edge==='left'||port.edge==='right',dir=port.reverse?-1:1
  return p.pads.length>=2&&p.pads.every((a,i)=>{
    const b=p.pads[i-1]
    return a.number===String(i+1)&&a.layer===12&&a.plated&&(!i||(vertical?
      Math.abs(a.x-b.x)<0.01&&dir*(b.y-a.y)>0:Math.abs(a.y-b.y)<0.01&&dir*(a.x-b.x)>0))
  })
}

// Candidate centres at the desired point, legal edges and obstacle tangencies for each orthogonal rotation.
function fit(p:PcbPart,target:Point,b:PlacementInput['board'],fixed:PcbPart[],
  score:(p:PcbPart)=>number,port?:Port){
  let winner:PcbPart|undefined,best=Infinity
  const obstacles=fixed.map(a=>envelope(a,true))
  for(let q=0;q<4;q++){
    const r=pose(p,q,0,0),box=envelope(r,true)
    const w=Math.max(-box.minX,box.maxX),h=Math.max(-box.minY,box.maxY)
    if(port&&!along(r,port))continue
    const x0=b.minX+b.marginMil+w,x1=b.maxX-b.marginMil-w,y0=b.minY+b.marginMil+h,y1=b.maxY-b.marginMil-h
    const xs=new Set([target.x,x0,x1]),ys=new Set([target.y,y0,y1])
    for(const a of obstacles){
      xs.add(a.minX-b.gapMil-w).add(a.maxX+b.gapMil+w)
      ys.add(a.minY-b.gapMil-h).add(a.maxY+b.gapMil+h)
    }
    for(const x of port?.edge==='left'?[x0]:port?.edge==='right'?[x1]:xs){
      if(x<x0||x>x1)continue
      for(const y of port?.edge==='top'?[y1]:port?.edge==='bottom'?[y0]:ys){
        if(y<y0||y>y1||obstacles.some(a=>Math.max(x-w-a.maxX,a.minX-x-w,y-h-a.maxY,a.minY-y-h)<b.gapMil-1e-8))continue
        const placed=pose(p,q,x,y),value=score(placed)
        if(value<best){winner=placed;best=value}
      }
    }
  }
  return winner
}

function ordered(s:PcbSnapshot){
  const copy=structuredClone(s)
  for(const p of copy.parts.sort(byRef))p.pads.sort((a,b)=>Number(a.number)-Number(b.number))
  return copy
}

function auditCaps(parts:PcbPart[],capacitors:Placement['capacitors']){
  const pads=parts.flatMap(p=>p.pads.map(a=>({...a,pin:p.ref+'.'+a.number})))
  return auditBoard([],{pads,lines:[]},{capacitors,connectors:[],rails:[]})
}

/** Only accepts pre-routing snapshots already bound to the source design by readPcb. Units are absolute mil. */
export function planPlacement(input:PlacementInput):Gate<Placement>{
  let path='/placement'
  const bad=(message:string)=>reject('PLACEMENT_INVALID',path,'proposal',message)
  try{
    const {board:b,modules,ports:locks=[]}=input,{compiled,library}=lockDesign(input.design)
    const snapshot=ordered(input.snapshot),{parts,layers}=snapshot
    if(input.sides!==undefined&&input.sides!=='top'&&input.sides!=='prefer-top')return bad('请明确仅顶层或顶层优先')
    if(![b.minX,b.maxX,b.minY,b.maxY].every(Number.isFinite)||
      ![width(b),height(b),b.marginMil,b.gapMil,b.maxBypassMm,b.minThermalMm].every(positive))return bad('请核对矩形板框、板边和器件净距、去耦上限及隔热距离')
    const ids=parts.flatMap(p=>[p.id,...p.pads.map(a=>a.id)])
    const seed=input.stack
    const bound=seed===undefined?!twoLayerIssue(layers)&&same(layers.activeCopper,[1,2])&&(!layers.copperOrder||same(layers.copperOrder,[1,2])):
      verifyStackSeed(seed).ok&&same(layers,analyzeLayers(seed.reopened.stack))&&seed.target.projectId===snapshot.projectId&&
      seed.target.schematicUuid===snapshot.schematicUuid&&seed.target.pcbUuid===snapshot.pcbUuid
    if(snapshot.unit!=='mil'||!bound||
      ![snapshot.projectId,snapshot.schematicUuid,snapshot.pcbUuid].every(v=>v?.trim())||parts.length!==library.size||
      new Set(parts.map(p=>p.ref)).size!==parts.length||new Set(ids).size!==ids.length)return bad('工程、叠层或器件清单不符')
    const groups=new Map<string,string>()
    if(modules){
      if(new Set(modules.map(m=>m.id)).size!==modules.length)return bad('功能模块编号冲突')
      for(const {id,refs} of modules){
        if(!id.trim()||!refs.length)return bad('缺少模块标识或器件')
        for(const ref of refs){
          if(groups.has(ref)||!library.has(ref))return bad('模块存在重复或未知器件')
          groups.set(ref,id)
        }
      }
      if(groups.size!==parts.length)return bad('模块未覆盖全部器件')
    }
    const chips:PcbPart[]=[],headers:PcbPart[]=[],passives:PcbPart[]=[],aux:PcbPart[]=[],sensors=new Set<string>(),keepouts:string[]=[]
    const part=(p:PcbPart)=>library.get(p.ref) as SystemMatch
    for(const p of parts){
      path='/parts/'+p.ref
      const d=part(p),row=compiled.parts.find(a=>a.ref===p.ref)!
      auditPcbPart(p)
      if(p.layer!==1||p.pads.length!==d.pads||p.pads.some(a=>{
        const net=row.pins[a.number]
        return !net||a.net!==(net==='NC'?'':net)
      }))return bad('需顶面正交器件、完整外廓和逐脚一致的实际焊盘')
      for(const a of d.pins)if(!pin(p,a.number).net&&/^(EP|EXPOSED[ _-]?PAD)$/i.test(a.name))keepouts.push(p.ref+'.'+a.number)
      if('rating' in d){
        if(d.rating.kind==='header')headers.push(p)
        else if(d.rating.kind==='bypass')passives.push(p)
        else aux.push(p)
      }else{
        chips.push(p)
        if(d.kind==='sensor'){
          if(d.sha256!==shtDigest)return bad('缺少传感器封装与禁铜规则依据')
          try{sensorBody(p)}catch{return bad('传感器本体下仅允许原厂规定的四个功能焊盘')}
          sensors.add(p.ref)
        }
      }
    }
    path='/capacitors'
    const supplyPins=chips.flatMap(p=>{
      const pins=part(p).pins
      return pins.filter(a=>/^(?:VCC|VDD(?:A|_\d+)?)$/.test(a.name)).map(a=>{
        const label=a.name==='VCC'?'GND':a.name.replace(/^VDD/,'VSS')
        const returns=pins.filter(g=>g.name===label)
        if(returns.length!==1)throw Error()
        const v=pin(p,a.number),g=pin(p,returns[0].number)
        if(!v.net||!g.net||v.net===g.net)throw Error()
        return {ref:p.ref,label:a.name,v,g}
      })
    })
    if(chips.some(p=>!supplyPins.some(r=>r.ref===p.ref)))return bad('未识别芯片的供电脚和接地脚')
    const supplies=new Set(supplyPins.map(r=>r.v.net)),grounds=new Set(supplyPins.map(r=>r.g.net))
    if(seed&&(grounds.size!==1||!grounds.has(seed.input.ground)))return bad('芯片接地网络与核准叠层不符')
    const caps:PcbPart[]=[]
    for(const p of passives)(p.pads.some(a=>supplies.has(a.net))?caps:aux).push(p)
    path='/ports'
    if(!chips.length||!headers.length||!caps.length||new Set(locks.map(l=>l.ref)).size!==locks.length||
      locks.some(l=>!headers.some(p=>p.ref===l.ref)||!edges.includes(l.edge)||l.reverse!==undefined&&typeof l.reverse!=='boolean'))
      return bad('缺主芯片、排针或去耦，或排针板边要求冲突')
    const fixed:PcbPart[]=[],ports:Port[]=[],origin=center(b),thermal:Placement['thermal']=[],capacitors:Placement['capacitors']=[]
    const get=(ref:string)=>fixed.find(p=>p.ref===ref)!
    const signal=(net:string)=>net&&!supplies.has(net)&&!grounds.has(net)
    const weights=sharedNetWeights(compiled.wiring.nets.filter(n=>signal(n.name)),s=>s.split('.')[0])
    const main=chips.filter(p=>!sensors.has(p.ref)),cold=chips.filter(p=>sensors.has(p.ref))
    if(!main.length)return bad('缺少控制器或逻辑门')
    const seeds=clusterLayout(main.map(p=>({id:p.ref,w:width(p.bbox),h:height(p.bbox)})),weights,b.gapMil*3)
    for(const p of main){
      path='/parts/'+p.ref
      // clusterLayout returns (0,0) for a singleton, normalised envelope coordinates otherwise.
      const offset=seeds.pos.get(p.ref)!,target=main.length===1?origin:{x:origin.x+offset.x-seeds.bbox.w/2,y:origin.y-offset.y+seeds.bbox.h/2}
      const chosen=fit(p,target,b,fixed,c=>dist(center(c.bbox),target))
      if(!chosen)return bad('主芯片外廓无法满足板边和间距')
      fixed.push(chosen)
    }
    for(const p of headers.sort((a,b)=>Number(locks.some(l=>l.ref===b.ref))-Number(locks.some(l=>l.ref===a.ref)))){
      path='/ports/'+p.ref
      const lock=locks.find(l=>l.ref===p.ref),options=lock?[lock]:edges.map(edge=>({ref:p.ref,edge}))
      const score=(c:PcbPart)=>{
        const targets=c.pads.flatMap(a=>main.flatMap(m=>get(m.ref).pads.filter(z=>signal(a.net)&&z.net===a.net).map(z=>dist(a,z))))
        return (targets.length?Math.max(...targets):dist(center(c.bbox),origin))
      }
      const matches=options.flatMap(port=>{
        const row=fit(p,origin,b,fixed,score,port)
        return row?[{port,row,cost:score(row)}]:[]
      }).sort((a,b)=>a.cost-b.cost)
      if(!matches.length)return bad('单排直插排针的板边、针序或插接空间不足')
      fixed.push(matches[0].row);ports.push({...matches[0].port})
    }
    for(const p of cold){
      path='/thermal/'+p.ref
      // The two supply lands must exit away from the sensor body, with space for the bypass on that side.
      const room=b.gapMil+b.marginMil+Math.min(...caps.map(a=>Math.min(width(a.bbox),height(a.bbox))))
      const chosen=fit(p,origin,b,fixed,c=>{
        for(const port of sensorBody(c).ports){
          if(!supplies.has(port.net)&&!grounds.has(port.net))continue
          const free=port.vertical?(port.sign>0?b.maxY-c.bbox.maxY:c.bbox.minY-b.minY):
            (port.sign>0?b.maxX-c.bbox.maxX:c.bbox.minX-b.minX)
          if(free<room)return Infinity
        }
        const d=Math.min(...main.map(m=>space(envelope(c,true),envelope(get(m.ref),true))))
        return d*mm>=b.minThermalMm?-d:Infinity
      })
      if(!chosen)return bad('传感器与发热器件的外廓净距不足')
      fixed.push(chosen)
      for(const m of main)thermal.push({sensor:p.ref,source:m.ref,distanceMm:space(envelope(chosen),envelope(get(m.ref)))*mm})
    }
    // Bind every bypass to a reviewed supply label and its corresponding return, never the nearest same-net part.
    const required=supplyPins.map(({ref,label,v,g})=>{
      const p=get(ref)
      return {p,label,v:pin(p,v.number),g:pin(p,g.number)}
    })
    const covered=new Set<PcbPad>(),local=new Map<PcbPad,PcbPart>()
    for(const c of caps.sort((a,b)=>{
      const nf=(p:PcbPart)=>{const d=part(p);return 'rating' in d&&d.rating.kind==='bypass'?d.rating.nf:0}
      return nf(a)-nf(b)
    })){
      path='/capacitors/'+c.ref
      const purpose=compiled.mapping.get(c.ref)!.purpose
      if(compiled.plan.parts.find(r=>r.ref===c.ref)?.purpose!==purpose)return bad('去耦用途与核准方案不一致')
      const hint=purpose.split(/\s+/),labels=required.filter(r=>hint.includes(r.label))
      const owner=chips.find(p=>hint.includes(p.ref))
      let targets=(labels.length?labels:required).filter(({v,g})=>c.pads.some(a=>a.net===v.net)&&c.pads.some(a=>a.net===g.net))
      if(owner)targets=targets.filter(r=>r.p.ref===owner.ref)
      if(targets.length!==1&&groups.size)targets=targets.filter(r=>groups.get(r.p.ref)===groups.get(c.ref))
      const {v,g,p}=targets[0]??{}
      if(targets.length!==1||c.pads.length!==2)return bad('缺少唯一的去耦电源脚与回流脚')
      // Parallel capacitors extend the first local pair. Independent distance scores can interleave the two rails.
      const first=local.get(v)
      const exits=sensors.has(p.ref)?sensorBody(p).ports:[]
      const selected=fit(c,first?center(first.bbox):pair(v,g),b,fixed,r=>{
        const [x,y]=r.pads.map(z=>{
          const exit=exits.find(a=>a.net===z.net)
          if(exit&&exit.sign*(exit.vertical?z.y-exit.y:z.x-exit.x)<=0)return Infinity
          const source=z.net===v.net?v:g,anchor=first?.pads.find(a=>a.net===z.net)??source
          return dist(source,anchor)+dist(anchor,z)
        })
        return Math.max(x,y)*mm<=b.maxBypassMm?Math.max(x,y)+x+y:Infinity
      })
      if(!selected)return bad('去耦电容的供电或接地路径超过指定焊盘距离')
      fixed.push(selected)
      if(!first)local.set(v,selected)
      if(!/储能|\bbulk\b/i.test(purpose))covered.add(v)
      const pins=(a:PcbPad)=>[p.ref+'.'+a.number,c.ref+'.'+c.pads.find(z=>z.net===a.net)!.number]
      capacitors.push({supply:v.net,ground:g.net,powerPins:pins(v),returnPins:pins(g),maxMm:b.maxBypassMm})
    }
    if(required.some(r=>!covered.has(r.v)))return bad('存在缺少独立去耦的供电脚')
    const choices:{top:PcbPart,bottom?:PcbPart,target:Point,score:(r:PcbPart)=>number}[]=[]
    for(const p of aux){
      path='/parts/'+p.ref
      const matches=chips.flatMap(m=>get(m.ref).pads.filter(z=>signal(z.net)&&p.pads.some(a=>a.net===z.net))
        .map(z=>({z,weight:groups.has(p.ref)&&groups.get(p.ref)===groups.get(m.ref)?2:1})))
      if(!matches.length)return bad('找不到该辅助件所属的功能信号')
      const target=matches.sort((a,b)=>b.weight-a.weight)[0].z
      const bottom=input.sides==='prefer-top'&&reversible(p,part(p))?bottomPose(p):undefined
      choices.push({top:p,bottom,target,score:r=>matches.reduce((cost,{z,weight})=>cost+weight*dist(z,r.pads.find(a=>a.net===z.net)!),0)})
    }
    // Preserve the original greedy top plan. Then search side assignments in order of increasing flip count.
    const {blocks,guard}=sideRules(sensors,keepouts),maxFlips=choices.filter(c=>c.bottom).length
    let budget=512+choices.length
    function place(index:number,flips:number):boolean{
      if(index===choices.length)return flips===0
      const {top,bottom,target,score}=choices[index]
      for(const p of flips&&bottom?[top,bottom]:[top]){
        if(flips-Number(p.layer===2)>choices.length-index-1)continue
        if(--budget<0)return false
        path='/parts/'+p.ref
        const obstacles=fixed.filter(q=>blocks(p,q)).map(q=>p.layer===q.layer?q:guard(q))
        const selected=fit(p,target,b,obstacles,score)
        if(!selected)continue
        fixed.push(selected)
        if(place(index+1,flips-Number(p.layer===2)))return true
        fixed.pop()
      }
      return false
    }
    for(let flips=0;!place(0,flips);flips++){
      if(budget<0)return bad('辅助件翻面搜索达到上限，请增大板框或调整接口位置')
      if(flips===maxFlips)return bad('辅助器件无法放入板框')
    }
    const checks=auditCaps(fixed,capacitors)
    if(checks.some(r=>r.status!=='pass'))return bad('实际焊盘的去耦供电与回流距离未通过')
    snapshot.parts=fixed.sort(byRef)
    const moves=fixed.map(({ref,id,x,y,rotation,layer})=>({ref,id,x,y,rotation,...(layer===2?{layer}:{})}))
    return {ok:true,value:{snapshot,moves,ports,keepouts,thermal,capacitors,checks},warnings:[]}
  }catch{return bad('缺少可复核的元件、脚表或板框证据')}
}

// Compare pad positions relative to the observed origin so pose and pad tolerances cannot accumulate.
function equivalent(p:PcbPart,t:PcbPart){
  const near=(a:number,b:number)=>Math.abs(a-b)<=poseTolerance
  const align=(a:Point & {rotation:number},b:Point & {rotation:number},pad=false)=>{
    const fits=(k:keyof Point)=>pad?Math.abs(a[k]-p[k]-(b[k]-t[k]))<=padStep+1e-8:near(a[k],b[k])
    if(!fits('x')||!fits('y')||wrap(a.rotation)!==wrap(b.rotation))throw Error()
    return {...a,x:b.x,y:b.y,rotation:b.rotation}
  }
  return p.pads.length===t.pads.length&&(['minX','minY','maxX','maxY'] as const).every(k=>near(p.bbox[k],t.bbox[k]))&&
    same({...align(p,t),bbox:t.bbox,pads:p.pads.map((a,i)=>align(a,t.pads[i],true))},t)
}

/** Re-run on the original input and compare every observed pad after movement or reopening. */
export function verifyPlacement(input:PlacementInput,actual:PcbSnapshot):Gate<Placement>{
  const plan=planPlacement(input)
  if(!plan.ok)return plan
  const bad=(path:string)=>reject('PLACEMENT_MISMATCH',path,'operator','重读工程、器件外廓或实际焊盘与计划不一致')
  try{
    const snapshot=ordered(actual),{parts,...meta}=snapshot,{parts:expected,...target}=plan.value.snapshot,b=input.board
    if(!same(meta,target)||parts.length!==expected.length)return bad('/pcb')
    const {blocks,guard}=sideRules(new Set(plan.value.thermal.map(t=>t.sensor)),plan.value.keepouts)
    const boxes=parts.map(a=>envelope(a)),across=parts.map(a=>envelope(guard(a)))
    for(const [i,p] of parts.entries()){
      auditPcbPart(p)
      const a=boxes[i]
      if(!equivalent(p,expected[i])||Math.min(a.minX-b.minX,b.maxX-a.maxX,a.minY-b.minY,b.maxY-a.maxY)<b.marginMil-1e-8||
        parts.some((q,j)=>{
          if(j<=i||!blocks(p,q))return false
          const bounds=p.layer===q.layer?boxes:across,u=bounds[i],v=bounds[j]
          return Math.max(u.minX-v.maxX,v.minX-u.maxX,u.minY-v.maxY,v.minY-u.maxY)<b.gapMil-1e-8
        }))
        return bad('/parts/'+p.ref)
    }
    const bbox=(ref:string)=>boxes[parts.findIndex(p=>p.ref===ref)]
    const thermal=plan.value.thermal.map(t=>({...t,distanceMm:space(bbox(t.sensor),bbox(t.source))*mm}))
    if(thermal.some(t=>t.distanceMm<b.minThermalMm))return bad('/thermal')
    for(const ref of new Set(thermal.map(t=>t.sensor)))sensorBody(parts.find(p=>p.ref===ref)!)
    const checks=auditCaps(parts,plan.value.capacitors)
    if(checks.some(c=>c.status!=='pass'))return bad('/capacitors')
    return {...plan,value:{...plan.value,snapshot,checks,thermal}}
  }catch{return bad('/pcb')}
}
