import assert from 'node:assert/strict'
import test from 'node:test'
import {compareArtwork,compareGerber,type MaskEvidence} from '../src/agents/research/pcb-fabrication-copper.ts'
import {verifyStackGerber} from '../src/agents/research/pcb-stack-fabrication.ts'
import {verifyStackReturn} from '../src/agents/research/pcb-stack-return.ts'
import {box,stackReturnFixture} from './research-pcb-stack-return-fixture.ts'

const inner1='Gerber_InnerLayer1.G1',inner2='Gerber_InnerLayer2.G2'
const through='Drill_PTH_Through.DRL',viaDrill='Drill_PTH_Through_Via.DRL'
const xy=(x:number,y:number)=>`G01X${Math.round(x*2540)}Y${Math.round(y*2540)}`
const mm=(mil:number)=>(mil*.0254).toFixed(5)
const ring=(path:(string|number)[])=>{
  const n=path.filter((p,i)=>typeof p==='number'&&path[i-1]!=='ARC') as number[],rows:string[]=[]
  while(n.length)rows.push(xy(n.shift()!,n.shift()!)+(rows.length?'D01*':'D02*'))
  return rows.join('\n')
}

function fixture(chordX?:number,order=[1,15,16,2]){
  const {input,observed,plan}=stackReturnFixture(),{parts}=input.placement.snapshot
  const files=new Map<string,string>(),masks:MaskEvidence[]=[],pads=parts.flatMap(p=>p.pads)
  const vias=[...observed.vias,...observed.stitches],holes=pads.filter(p=>p.plated)
  if(chordX!==undefined)for(const [i,plane] of observed.poured.entries()){
    observed.pours[i].lineWidth=.2;plane.id=plane.parent
    const hole=i===0?box(171,229,229,171):[171,229,'L',229,229,229,171,171,171,chordX,199.6,'ARC',-4,chordX,200.4,'L',171,229]
    Object.assign(plane.fills[0],{lineWidth:8,path:[box(16,16,544,364),hole]})
  }
  // Distinct voids catch swaps even if labels are rewritten. Extra layers exercise artwork only.
  for(const layer of order.slice(3,-1))observed.poured.push({...structuredClone(observed.poured[0]),layer})
  for(const [i,p] of observed.poured.entries())if(i)p.fills[0].path.push(box(450-i*10,330,490,300))
  for(const p of pads)p.shape='ELLIPSE'
  function artwork(name:string,layerName:string){
    const tool:string[]=[],draw:string[]=[]
    function add(d:number,path:string){
      const id=10+tool.length
      tool.push(`%ADD${id}C,${mm(d)}*%`);draw.push(`G54D${id}*`,path)
    }
    return {add,draw,save:()=>files.set(name,[`G04 Layer: ${layerName}*`,`G04 Layer Configs: ${order},3,4,5,6,7,8,9,10,11,13,14,56*`,
      '%FSLAX45Y45*%','%MOMM*%',...tool,'G75*',...draw,'M02*'].join('\n'))}
  }
  for(const [i,layer] of order.entries()){
    const title=layer===1?'TopLayer':layer===2?'BottomLayer':`InnerLayer${i}`,ext=layer===1?'GTL':layer===2?'GBL':`G${i}`
    const copper=artwork(`Gerber_${title}.${ext}`,title),side=pads.filter(p=>p.layer===layer||p.plated)
    for(const p of side)copper.add(p.w,xy(p.x,p.y)+'D03*')
    for(const v of vias)copper.add(v.diameter,xy(v.x,v.y)+'D03*')
    for(const l of observed.lines.filter(l=>l.layer===layer))copper.add(l.width,xy(l.x1,l.y1)+'D02*\n'+xy(l.x2,l.y2)+'D01*')
    for(const f of observed.poured.find(p=>p.layer===layer)?.fills??[]){
      copper.draw.push('G36*',...f.path.map(ring),'G37*')
      if(f.lineWidth)copper.add(f.lineWidth,f.path.map(ring).join('\n'))
    }
    copper.save()
    if(layer!==1&&layer!==2)continue
    const mask=artwork(layer===1?'Layer.GTS':'Layer.GBS','solder'),paste=artwork(layer===1?'Layer.GTP':'Layer.GBP','paste')
    for(const p of side){
      masks.push({padId:p.id,layer,solderMil:2,pasteMil:0})
      mask.add(p.w+4,xy(p.x,p.y)+'D03*')
      if(!p.plated)paste.add(p.w,xy(p.x,p.y)+'D03*')
    }
    mask.save();paste.save()
  }
  const outline=artwork('Layer.GKO','outline');outline.add(10,ring(box(0,380,560,0)));outline.save()
  for(const [name,items] of [[through,[...holes,...vias]],[viaDrill,vias]] as const){
    files.set(name,[';TYPE=PLATED','M48','METRIC,LZ,0000.00000',...items.map((v,i)=>`T0${i+1}C${mm(v.hole!)}`),
      '%','G05','G90',...items.map((v,i)=>`T0${i+1}\nX${mm(v.x)}Y${mm(v.y)}`),'M30'].join('\n'))
  }
  const face=(layer:number)=>layer===1?'T':'B'
  files.set('FlyingProbeTesting.json',JSON.stringify({lengthUnit:'mil',
    components:{fields:['COMPONENT_NAME','LAYER','X_COORDINATE','Y_COORDINATE','ANGLE'],rows:parts.map(p=>[p.ref,face(p.layer),p.x,p.y,0])},
    pins:{fields:['PIN_NAME','PIN_X','PIN_Y','LAYER','PIN_TYPE','NET_NAME','PAD_SHAPE','PAD_SIZEX','PAD_SIZEY','HOLE_SIZE','HOLE_LEN','PAD_ANGLE'],
      rows:parts.flatMap(p=>p.pads.flatMap(a=>{
        const row=[p.ref+'_'+a.number,a.x,a.y,face(p.layer),a.plated?'DIP':'SMD',a.net,'C',a.w,a.h,a.hole??0,a.hole??0,0]
        return a.plated?[row,row]:[row]
      }))}}))
  const run=()=>verifyStackGerber(files,plan,input,observed,masks)
  const compare=()=>compareArtwork(files,{parts,board:input.board,width:10,order,lines:observed.lines,vias},observed,masks)
  return {files,plan,input,observed,masks,run,compare}
}

test('六、八层按实际内层序号复核每层实铜，替换图形并保留正确层名也拒绝',()=>{
  for(const order of [[1,15,16,17,18,2],[1,15,16,17,18,19,20,2]]){
    const f=fixture(undefined,order);f.compare()
    for(let n=1;n<=order.length-2;n++){
      const key=`Gerber_InnerLayer${n}.G${n}`,raw=f.files.get(key)!
      f.files.delete(key);assert.throws(f.compare)
      f.files.set(key,raw.replace(xy(200,255)+'D03*',''));assert.throws(f.compare)
      f.files.set(key,f.files.get(n===1?inner2:inner1)!.replace(/InnerLayer\d/,`InnerLayer${n}`));assert.throws(f.compare)
      f.files.set(key,raw)
    }
    f.files.set('Gerber_InnerLayer7.G7',f.files.get(inner1)!);assert.throws(f.compare)
  }
  for(const order of [[1,15,16,17,2],[1,15,16,18,17,2],[1,15,16,17,18,19,2]])assert.throws(fixture(undefined,order).compare)
})

test('四层拒绝错层、漏层、多层、伪装内层及替换层头后的互换',()=>{
  for(const mutate of [
    (m:Map<string,string>)=>m.delete(inner1),
    (m:Map<string,string>)=>m.set('Gerber_InnerLayer3.G3',m.get(inner2)!),
    (m:Map<string,string>)=>m.set('Extra.G2',m.get(inner2)!),
    (m:Map<string,string>)=>m.set(inner1,m.get(inner2)!),
    (m:Map<string,string>)=>m.set(inner2,m.get(inner2)!.replace('InnerLayer2','InnerLayer1')),
    (m:Map<string,string>)=>m.set(inner2,m.get(inner2)!.replace('1,15,16,2','1,16,15,2')),
    (m:Map<string,string>)=>m.set(inner2,m.get(inner2)!.replace('1,15,16,2','1,15,16,44,2')),
    (m:Map<string,string>)=>m.set(inner2,'  G04 Layer: InnerLayer1*\n'+m.get(inner2)),
    (m:Map<string,string>)=>m.set(inner2,m.get(inner1)!.replace('InnerLayer1','InnerLayer2')),
    (m:Map<string,string>)=>{m.set('Gerber_InnerLayer1.GL1',m.get(inner1)!);m.delete(inner1)}
  ]){const f=fixture();mutate(f.files);assert(!f.run().ok)}
})

test('各层独立检查每个通孔盘、信号孔和补地孔，实填、钻孔及外层开口不能缺失',()=>{
  for(const name of [inner1,inner2,'Gerber_TopLayer.GTL','Gerber_BottomLayer.GBL'])for(const [x,y] of [[350,100],[200,200],[200,255]]){
    const f=fixture(),data=f.files.get(name)!.replace(xy(x,y)+'D03*','');f.files.set(name,data);assert(!f.run().ok,name)
  }
  for(const name of [through,viaDrill,'Layer.GTS','Layer.GBS','Layer.GTP','Layer.GBP','Layer.GKO','FlyingProbeTesting.json']){
    const f=fixture();f.files.delete(name);assert(!f.run().ok,name)
  }
  const f=fixture();f.files.set(inner1,f.files.get(inner1)!.replace('G36*','%LPC*%\nG36*'));assert(!f.run().ok)
  const g=fixture();g.masks.pop();assert(!g.run().ok)
  const h=fixture();h.files.set(through,h.files.get(through)!.replace(mm(15),mm(16)));assert(!h.run().ok)
})

test('四层须有电气叠层核准、实际层序和实测孔跨层，双层入口仍拒绝四层',()=>{
  const f=fixture();f.plan.verification='copper';assert(!f.run().ok)
  const g=fixture();g.input.placement.snapshot.layers.copperOrder=[1,16,15,2];assert(!g.run().ok)
  const h=fixture();h.observed.stitches[0].copperSpan=[1,2];assert(!h.run().ok)
  const {files,input,observed}=fixture(),placed={placement:input.placement,request:input,outline:{width:10}}
  assert.throws(()=>compareGerber(files,{placed,...observed,ground:{observation:observed,stitches:observed.stitches}} as unknown as Parameters<typeof compareGerber>[1]))
})

test('实测双内层按 G1、G2 对照，飞针表、三处钻孔、开口独立匹配且保留原始证据',()=>{
  const f=fixture(),before=structuredClone(f.observed),r=f.run();assert(r.ok,JSON.stringify(r))
  assert.deepEqual(r.value.layers,[1,15,16,2]);assert.equal(r.value.drills,3);assert.equal(r.value.chords,0)
  assert.deepEqual(r.value.parts,f.input.placement.snapshot.parts);assert.deepEqual(f.observed,before)
})

test('SDK 实填短弧导出为弦后复查两内层净距，不改变原始回执',()=>{
  const f=fixture(171),before=structuredClone(f.observed),r=f.run();assert(r.ok,JSON.stringify(r))
  assert.equal(r.value.chords,1);assert.deepEqual(f.observed,before)
  f.files.set(inner1,f.files.get(inner1)!.replace(mm(8),mm(7)));assert(!f.run().ok)
  // The arc clears the via. Its straight chord at x=171.001 intrudes by 0.001 mil.
  const g=fixture(171.001);assert(verifyStackReturn(g.plan,g.input,g.observed).ok)
  const bad=g.run();assert(!bad.ok);assert.equal(bad.issues[0].path,'/stack/return/plane/16')
})

test('非铜层 45、46 不计入启用铜层数',()=>{
  const f=fixture();f.files.set(inner1,f.files.get(inner1)!.replace('14,56','14,45,46,56'));assert(f.run().ok)
})

test('双层制造入口拒绝与铜序矛盾的层数及启用层证据',()=>{
  const {files,input,observed,masks}=fixture(),placed={placement:input.placement,request:input,outline:{width:10}}
  files.delete(inner1);files.delete(inner2)
  for(const [name,text] of files)files.set(name,text.replace('1,15,16,2','1,2'))
  const poured=observed.poured.map((p,i)=>({...p,layer:i+1}))
  for(const [i,name] of ['Gerber_TopLayer.GTL','Gerber_BottomLayer.GBL'].entries()){
    const region=['G36*',...poured[i].fills[0].path.map(ring),'G37*','M02*'].join('\n')
    files.set(name,files.get(name)!.replace('M02*',region))
  }
  const board={placed,...observed,ground:{stitches:observed.stitches,observation:{poured}}}
  const check=()=>compareGerber(files,board as unknown as Parameters<typeof compareGerber>[1],masks)
  placed.placement.snapshot.layers.copperOrder=[1,2]
  assert.throws(check)
  placed.placement.snapshot.layers={layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null}
  check()
  const bottom='Gerber_BottomLayer.GBL'
  files.set(bottom,files.get(bottom)!.replace('Configs: 1,2','Configs: 1,15,16,17,18,2'))
  assert.throws(check)
})
