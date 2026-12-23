import assert from 'node:assert/strict'
import test from 'node:test'
import {measureMasks,type MaskSource} from '../src/agents/research/pcb-masks.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'

const row=(type:string,id:string,b:unknown)=>JSON.stringify({type,id})+'||'+JSON.stringify(b)+'|'
function fixture(){
  const part:PcbPart={ref:'R1',id:'r',x:20,y:30,bbox:{minX:10,minY:25,maxX:30,maxY:45},rotation:90,layer:2,footprintUuid:'fp',
    pads:[{id:'rp1',number:'1',net:'A',x:20,y:40,w:6,h:6,layer:2,rotation:90,shape:'RECT',plated:false,hole:null}]}
  const pad={num:'1',centerX:10,centerY:0,layerId:1,padAngle:0,defaultPad:{padType:'RECT',width:6,height:6},
    topPasteExpansion:-3937.008,topSolderExpansion:1.969}
  const paste={layerId:7,fillStyle:'SOLID',width:0.2,path:[[6,-2,'L',14,-2,14,3,6,3,6,-2]]}
  const raw:MaskSource={footprints:[{uuid:'fp',src:''}],pads:[{id:'rp1',mask:{topSolderMask:2,bottomSolderMask:2,topPasteMask:-3937,bottomPasteMask:-3937}}]}
  const run=(extra='',meta=row('META','META',{title:'PKG'}))=>{
    raw.footprints[0].src=[meta,row('PAD','p1',pad),row('FILL','f1',paste),extra].join('\n');return measureMasks([part],raw)
  }
  return {run,part,pad,paste,raw}
}

test('工程封装名必须来自唯一且非空的 META.title',()=>{
  const f=fixture(),meta=row('META','META',{title:'PKG'})
  for(const text of ['',row('META','META',{title:' '}),row('META','META',{title:3}),meta+'\n'+meta]){
    assert.throws(()=>f.run('',text))
  }
})

test('按实际面别、旋转和钢网开口重建工程封装，精确扩展与 SDK 对照',()=>{
  const f=fixture(),[m]=f.run()
  assert.deepEqual(m,{padId:'rp1',layer:2,solderMil:1.969,pasteMil:-3937.008,polygon:[{x:18,y:36},{x:18,y:44},{x:23,y:44},{x:23,y:36},{x:18,y:36}]})
  f.part.layer=1;f.part.pads[0].layer=1
  assert.deepEqual(f.run()[0].polygon?.[0],{x:22,y:36})
})

test('拒绝异板封装、精度漂移、与图元不符的负开口、贴膏层错面、部分缺失或多余的关联',()=>{
  for(const fault of ['position','mask','double','footprint','untracked','duplicate','number','layer','open','width','extra']){
    const f=fixture()
    if(fault==='position')f.pad.centerY+=0.051
    if(fault==='mask')f.raw.pads[0].mask.bottomSolderMask=1.9
    if(fault==='double')f.raw.pads.push(f.raw.pads[0])
    if(fault==='footprint')f.part.footprintUuid='bad'
    if(fault==='untracked')f.part.pads[0].id='other'
    if(fault==='number')f.pad.num='2'
    if(fault==='layer')f.paste.layerId=8
    if(fault==='open')f.paste.path[0].pop()
    if(fault==='width')f.pad.defaultPad.width=5
    const extra=fault==='duplicate'?row('FILL','f2',f.paste):fault==='extra'?row('LINE','l',{layerId:7}):''
    assert.throws(()=>f.run(extra),fault)
  }
})
