import assert from 'node:assert/strict'
import test from 'node:test'
import {copperContact,pieces,readContour,type Path} from '../src/agents/research/pcb-pour-geometry.ts'

const box=(x:number,y:number,a:number,b:number):Path=>[x,y,'L',a,y,a,b,x,b,x,y]
const solid=(...path:Path[])=>pieces({id:'ground',lineWidth:0,fill:true,path},6)[0]
const traced=(...path:Path[])=>pieces({id:'ground',lineWidth:8,fill:true,path},6)[0]
const stroke=(...path:Path[])=>pieces({id:'heat',lineWidth:10,fill:false,path},6)[0]
const circle=(r:number,sign=-1):Path=>[-r,0,'ARC',sign*180,r,0,'ARC',sign*180,-r,0]
const wire=(x:number,y:number,width:number)=>({netName:'',layerId:1,x1:x,y1:y,x2:x,y2:y,width})

test('实填闭合点仅容许浮点末位误差，保留原始端点且不闭合有间隙的轮廓',()=>{
  const x=71.28290814267332,last=71.28290814267334,y=141.77769999999998
  const loop=box(x,y,x+30,y+20)
  loop[loop.length-2]=last
  const p=traced(loop)
  assert.equal(p.edges.at(-1)!.x2,x)
  assert.equal(loop.at(-2),last)
  assert.equal(readContour(loop).at(-1)!.x,last)
  loop[loop.length-2]=x+1e-11
  assert.throws(()=>traced(loop))
  assert.throws(()=>traced([x,y,'L',x+30,y,x+30,y+20,x,y+20,last,y+1e-11]))
})

test('带符号圆弧可以开头或连续使用，角度、方向和闭合均须受证据约束',()=>{
  const ccw=readContour([-10,0,'ARC',180,10,0]),cw=readContour([-10,0,'ARC',-180,10,0])
  assert(ccw.some(p=>Math.abs(p.y+10)<1e-7));assert(cw.some(p=>Math.abs(p.y-10)<1e-7))
  for(const bad of [0,Infinity,NaN,'90',360,720])assert.throws(()=>readContour([-10,0,'ARC',bad,10,0]))
  assert.throws(()=>readContour([1,0,'ARC',45,0]))
  assert.throws(()=>readContour([1,0,'ARC',45,0,1,2,3]))
  assert.throws(()=>solid([-10,0,'ARC',180,10,0]))
  assert.throws(()=>solid(box(-30,-30,30,30),circle(10,1)))
})

test('圆弧孔的真实边界约束投影、净距与铜颈，不能使用弦内插扩大铜面',()=>{
  assert(solid(circle(3)).covers({x:0,y:0}))
  assert.throws(()=>solid(circle(2.999)))
  const filled=solid(box(-30,-30,30,30),circle(10))
  assert(!filled.contains({x:0,y:0}));assert(filled.contains({x:7,y:8}))
  assert(filled.covers({x:13,y:0}));assert(!filled.covers({x:12.999,y:0}))
  assert(filled.projects(wire(13,0,6)));assert(!filled.projects(wire(12.999,0,6)))
  assert(filled.clearLine(wire(0,0,8),6));assert(!filled.clearLine(wire(0,0,8.001),6))
  const pad={x:0,y:0,w:4.8,h:6.4,shape:'RECT' as const,netName:'N',layerId:1,num:'1'}
  assert(filled.clearPad(pad,6));assert(!filled.clearPad({...pad,w:4.801},6))
  assert(!filled.projects({...wire(-15,12.999,6),x2:15}))
  assert(filled.projects({...wire(-15,13,6),x2:15}))
  assert.throws(()=>solid(box(-30,-30,30,30),circle(24.001)))
  assert(solid(box(-30,-30,30,30),circle(24)))
})

test('热焊辐条的宽度及圆帽必须计入边界与异网净距',()=>{
  const heat=stroke([0,0,'L',20,0])
  assert(heat.clearLine(wire(10,15,8),6));assert(!heat.clearLine(wire(10,14.999,8),6))
  assert(!heat.clearLine(wire(34.999,0,8),6))
  const pad={x:0,y:0,w:1,h:1,shape:'RECT' as const,netName:'N',layerId:1,num:'1'}
  assert(!solid(box(.5,-10,10,10)).clearPad(pad,1e-7))
})

test('Gerber 实测圆形轮廓描边同时扩大实体、缩小反焊盘，内外边净距仍须满足',()=>{
  const copper=traced(box(-30,-30,30,30),circle(26))
  assert(copper.solid&&copper.edges.every(e=>e.width===8))
  assert(!copper.contains({x:21.999,y:0}));assert(copper.contains({x:22.001,y:0}))
  assert(copper.covers({x:25,y:0}));assert(!copper.covers({x:24.999,y:0}))
  assert(copper.covers({x:31,y:0}));assert(!copper.covers({x:31.001,y:0}))
  assert(copper.clearLine(wire(0,0,24),10));assert(!copper.clearLine(wire(0,0,24.001),10))
  assert(copper.clearLine(wire(46,0,4),10));assert(!copper.clearLine(wire(45.999,0,4),10))
  const pad={x:0,y:0,w:14.4,h:19.2,shape:'RECT' as const,layerId:1,num:'1',netName:'N'}
  assert(copper.clearPad(pad,10));assert(!copper.clearPad({...pad,w:14.401},10))
  assert(copper.projects({...wire(-20,30.9,6),x2:20}))
  assert(!copper.projects({...wire(-20,31.001,6),x2:20}))
  assert(!copper.projects({...wire(-23,0,6),x2:23}))
  assert.throws(()=>traced(box(-30,-30,30,30),circle(30.001)))
  assert.throws(()=>solid(box(-30,-30,30,30),circle(26)))
})

test('长线与描边外缘、缩孔内缘相切时可复核完整投影，小于所需宽度的极短区间仍拒绝',()=>{
  const copper=traced(box(-100,-100,100,100),circle(30))
  const spans=(y:number)=>copper.projects({...wire(-79,y,7),x2:90})
  assert(spans(100.5));assert(!spans(100.501))
  assert(spans(29.5));assert(!spans(29.499))
})

test('热焊辐条圆帽与真实铜面的完整 6 mil 截面可用，差 0.001 mil 或钻孔穿过时不接通',()=>{
  const heat=stroke([0,0,'L',20,0]),ok=()=>true
  assert(copperContact(heat,solid(box(24,-20,60,20)),ok))
  assert(!copperContact(heat,solid(box(24.001,-20,60,20)),ok))
  assert(!copperContact(heat,solid(box(24,-20,60,20)),()=>false))
  assert(copperContact(heat,traced(box(28,-20,60,20)),ok))
  assert(!copperContact(heat,traced(box(28.001,-20,60,20)),ok))
  assert(copperContact(heat,traced(box(24.01,-20,60,20)),ok))
  assert(copperContact(stroke([0,0,'L',20,1e-13]),traced(box(24.01,-20,60,20)),ok))
  assert(!copperContact(heat,solid(box(24,-2.999,60,20)),ok))
  for(const f of [stroke([20,0,'L',0,0]),stroke([0,0,'L',0,-20])]){
    assert(copperContact(solid(box(-50,-50,50,50),circle(24)),f,ok))
    assert(!copperContact(solid(box(-50,-50,50,50),circle(24.001)),f,ok))
  }
})

test('非相邻短边正常拼接不形成窄颈，自交、重入和狭窄通道仍被拒绝',()=>{
  assert(solid([0,0,'L',3,0,3.1,0,20,0,20,20,0,20,0,0]))
  assert.throws(()=>solid([0,0,'L',20,0,10,0,20,20,0,20,0,0]))
  assert.throws(()=>solid([0,0,'L',20,20,0,20,20,0,0,0]))
  assert.throws(()=>solid([0,0,'L',20,0,20,10,30,10,30,0,50,0,50,30,30,30,30,15.99,20,15.99,20,30,0,30,0,0]))
  const notches=(gap:number):Path=>[0,0,'L',10,0,20,17,30,0,40,0,40,40,30,40,20,17+gap,10,40,0,40,0,0]
  assert.throws(()=>solid(notches(5.999)))
  assert(solid(notches(6)))
})
