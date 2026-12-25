import assert from 'node:assert/strict'
import type {GroundedBoard} from './pcb-pour.ts'
import {pieces,readContour,type Path,type PourFill} from './pcb-pour-geometry.ts'
import type {Copper,RouteInput} from './pcb-route-check.ts'
import type {PcbPad,PcbPart} from './pcb-transfer.ts'

type Aperture={shape:string,w:number,h:number,diameter?:number}
type Flash=Aperture & {x:number,y:number}
type Chord={path:Path,at:number}
type Stroke={x1:number,y1:number,x2:number,y2:number,width:number,arc?:{ccw:boolean,i:number,j:number,chord?:Chord}}
type Hole={x:number,y:number,hole:number|null}
type Point={x:number,y:number}
type Region=Point[][]
export type MaskEvidence={padId:string,layer:1|2,solderMil:number,pasteMil:number,polygon?:Point[]}
const mm=(mil:number)=>mil*0.0254
// The exporter rounds positions and aperture dimensions independently in mm.
const near=(actual:number,mil:number)=>Math.abs(actual-mm(mil))<=0.0002
const plotted=(actual:number,mil:number)=>Math.abs(actual-mm(mil))<=0.00000500001
const lines=(s:string)=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)

function consume<T>(expected:T[],matches:(item:T)=>boolean){
  const i=expected.findIndex(matches)
  assert(i>=0)
  return expected.splice(i,1)[0]
}

// LCEDA default artwork: 2 mil radial solder opening, tented vias, 1:1 SMD stencil.
function pad(p:PcbPad,expansion=0):Flash{
  const [w,h]=p.rotation%180?[p.h,p.w]:[p.w,p.h]
  if(p.shape==='ELLIPSE')assert(w===h)
  const base={x:p.x,y:p.y,w:w+2*expansion,h:h+2*expansion}
  if(p.shape!=='RECT')return {...base,shape:p.shape==='OVAL'?'O':'C'}
  const diameter=(p.round??0)*Math.min(w,h)/100+2*expansion
  return diameter?{...base,shape:'RoundRect',diameter}:{...base,shape:'R'}
}

// Check the entire macro, including polarity, rather than trusting its name.
const corners=['$2,$3','$4,$5','0-$2,0-$3','0-$4,0-$5']
const roundRect=['%AMRoundRect',...corners.map(p=>`1,1,$1,${p}`),
  ...corners.map((p,i)=>`20,1,$1,${p},${corners[(i+1)%4]},0`),`4,1,4,${corners},${corners[0]},0`,'%'].join('*')

function aperture(shape:string,params:string):Aperture{
  const values=params.split('X')
  assert(values.every(v=>/^-?\d+(?:\.\d+)?$/.test(v)&&Number.isFinite(+v)))
  const [a,b,x,u,y]=values.map(Number)
  assert(a>0)
  if(shape==='RoundRect'){
    // The first two vertices form an axis-aligned edge of the inner rectangle.
    assert(values.length===5&&((b===u&&x===-y)||(b===-u&&x===y)))
    return {shape,w:2*Math.abs(b)+a,h:2*Math.abs(x)+a,diameter:a}
  }
  assert(shape==='C'?values.length===1:values.length===2&&b>0)
  return {shape,w:a,h:b??a}
}

function commands(file:string){
  const body=lines(file).filter(l=>!/^G04 [^*]*\*$/.test(l))
  assert(body.shift()==='%FSLAX45Y45*%'&&body.shift()==='%MOMM*%'&&body.pop()==='M02*')
  return body
}

// LCEDA 4.1 writes G36 arcs as equal chords (0.2 mil maximum sagitta). It then
// strokes the same boundary with real G02/G03 arcs, except for sub-mil chords.
function fillRing(path:Path,width:number,strokes:Stroke[]){
  const points:Point[]=[]
  for(let k=0;k<path.length;){
    const command=path[k],a=points.at(-1)
    if(command==='L'||command==='ARC')k++
    const angle=command==='ARC'?path[k++]:undefined,x=path[k++],y=path[k++]
    assert(typeof x==='number'&&typeof y==='number'&&Number.isFinite(x)&&Number.isFinite(y))
    if(a){
      const stroke:Stroke={x1:a.x,y1:a.y,x2:x,y2:y,width}
      if(command==='ARC'){
        assert(width&&typeof angle==='number'&&Math.abs(angle)>0&&Math.abs(angle)<360)
        const theta=angle*Math.PI/180,dx=x-a.x,dy=y-a.y,u=.5/Math.tan(theta/2)
        const i=dx/2-u*dy,j=dy/2+u*dx,r=Math.hypot(i,j),phi=Math.atan2(-j,-i)
        const n=Math.ceil(Math.abs(theta)/(2*Math.acos(1-.2/r))),chord=Math.hypot(dx,dy)
        assert(n>=1&&points.length+n<=32768)
        // A single sub-mil chord must also be present in the G36 contour. For a
        // tight inside radius keep the previous 0.025 mil sagitta limit.
        const short=n===1&&chord<1&&(r>=width/2||chord*Math.abs(Math.tan(theta/4))/2<=.025)
        stroke.arc={ccw:theta>0,i,j,chord:short?{path,at:k-4}:undefined}
        for(let m=1;m<n;m++)points.push({x:a.x+i+r*Math.cos(phi+theta*m/n),y:a.y+j+r*Math.sin(phi+theta*m/n)})
      }
      if(width)strokes.push(stroke)
    }
    points.push({x,y})
  }
  assert(points.length>=4&&Math.hypot(points[0].x-points.at(-1)!.x,points[0].y-points.at(-1)!.y)<1e-7)
  return points
}

// A hole may be reached by a zero-area horizontal cut-in and an exact retrace.
// Unwind nested pairs. Keep real corners and compare them to the independent
// fill. Remove only the extra collinear vertices introduced by the cut-in.
function uncut(points:Point[]):Region{
  // Collapse zero-length moves before consuming both ends of a retraced cut.
  const raw=points.filter((p,i)=>!i||p.x!==points[i-1].x||p.y!==points[i-1].y)
  const rings:Region=[],pending:Point[]=[],cuts=new Set<Point>(),seen=new Map<string,number>()
  const finish=(ring:Point[])=>{
    const simple=ring.filter((p,k)=>{
      if(!cuts.has(p)||!k||k===ring.length-1)return true
      const a=ring[k-1],b=ring[k+1],dx=b.x-a.x,dy=b.y-a.y
      const split=(p.x-a.x)*(p.x-b.x)+(p.y-a.y)*(p.y-b.y)<0&&Math.abs((p.x-a.x)*dy-(p.y-a.y)*dx)<=.00001415*Math.hypot(dx,dy)
      return !split
    })
    assert(simple.length>=4);rings.push(simple)
  }
  for(let k=0;k<raw.length;k++){
    const p=raw[k],next=raw[k+1],key=`${p.x},${p.y}`,start=seen.get(key)
    if(start!==undefined&&next){
      const a=pending[start-1]
      assert(a&&a.x===next.x&&a.y===next.y&&a.y===p.y&&a.x<p.x)
      const hole=pending.splice(start)
      for(const v of hole)seen.delete(`${v.x},${v.y}`)
      finish([...hole,p]);cuts.add(a);k++
    }else{seen.set(key,pending.length);pending.push(p)}
  }
  finish(pending);return rings
}

// A region contains its own holes. The exporter may rotate the start vertex, reorder contours
// or reverse the whole region, but it must not change a hole's winding relative to its exterior.
function sameRegion(expected:Region,actual:Region){
  if(expected.length!==actual.length)return false
  return [1,-1].some(step=>{
    const rings=expected.slice()
    return actual.every(ring=>{
      const match=rings.findIndex(points=>{
        if(points.length!==ring.length)return false
        const n=points.length-1,start=points.findIndex(p=>plotted(ring[0].x,p.x)&&plotted(ring[0].y,p.y))
        return start>=0&&ring.every(({x,y},i)=>{
          const p=points[(start+n+step*i)%n]
          return plotted(x,p.x)&&plotted(y,p.y)
        })
      })
      if(match<0)return false
      rings.splice(match,1);return true
    })
  })
}

// Accept only positive, absolute Gerber. Within G36/G37 every D02 starts a closed ring.
function compareLayer(file:string,flashes:Flash[],strokes:Stroke[],regions:Region[]=[]){
  const tools=new Map<string,Aperture>(),chords:Chord[]=[]
  let tool:Aperture|undefined,start:Point|undefined,region:Region|undefined,hasMacro=false,multi=false
  for(const cmd of commands(file)){
    const draw=/^G01X(-?\d{1,9})Y(-?\d{1,9})D0([123])\*$/.exec(cmd)
    if(region){
      if(cmd==='G37*'){
        assert(region.length&&region.every(r=>r.length>=4&&r.at(-1)!.x===r[0].x&&r.at(-1)!.y===r[0].y))
        const rings=region.flatMap(uncut)
        consume(regions,r=>sameRegion(r,rings));region=undefined;continue
      }
      assert(draw&&draw[3]!=='3')
      if(draw[3]==='2')region.push([])
      assert(region.length);region.at(-1)!.push({x:+draw[1]/1e5,y:+draw[2]/1e5});continue
    }
    if(cmd==='G36*'){assert(regions.length);region=[];start=undefined;continue}
    if(cmd==='G75*'){multi=true;continue}
    if(cmd===roundRect){assert(!hasMacro);hasMacro=true;continue}
    const add=/^%ADD([1-9]\d+)([CRO]|RoundRect),([\dX.\-]+)\*%$/.exec(cmd)
    if(add){
      const [,id,shape,params]=add
      assert(!tools.has(id)&&(shape!=='RoundRect'||hasMacro))
      tools.set(id,aperture(shape,params));continue
    }
    const select=/^G54D(\d+)\*$/.exec(cmd)
    if(select){tool=tools.get(select[1]);assert(tool);start=undefined;continue}
    const arc=/^G0([23])X(-?\d{1,9})Y(-?\d{1,9})I(-?\d{1,9})J(-?\d{1,9})D01\*$/.exec(cmd)
    if(arc){
      assert(multi&&tool?.shape==='C'&&start)
      const [,op,x,y,i,j]=arc.map(Number),from=start,width=tool.w
      consume(strokes,s=>!!s.arc&&s.arc.ccw===(op===3)&&plotted(width,s.width)&&plotted(from.x,s.x1)&&plotted(from.y,s.y1)&&
        plotted(x/1e5,s.x2)&&plotted(y/1e5,s.y2)&&plotted(i/1e5,s.arc.i)&&plotted(j/1e5,s.arc.j))
      start={x:x/1e5,y:y/1e5};continue
    }
    assert(draw&&tool)
    const {shape,w,h,diameter}=tool,x=+draw[1]/1e5,y=+draw[2]/1e5
    if(draw[3]==='3'){
      consume(flashes,p=>p.shape===shape&&near(w,p.w)&&near(h,p.h)&&near(diameter??0,p.diameter??0)&&near(x,p.x)&&near(y,p.y))
      start=undefined;continue
    }
    if(draw[3]==='1'){
      assert(start&&shape==='C')
      const a=start
      const segment=(x1:number,y1:number,x2:number,y2:number)=>plotted(a.x,x1)&&plotted(a.y,y1)&&plotted(x,x2)&&plotted(y,y2)
      const stroke=consume(strokes,p=>(!p.arc||!!p.arc.chord)&&plotted(w,p.width)&&(segment(p.x1,p.y1,p.x2,p.y2)||segment(p.x2,p.y2,p.x1,p.y1)))
      if(stroke.arc?.chord)chords.push(stroke.arc.chord)
    }
    start={x,y}
  }
  assert(!region&&!regions.length&&!flashes.length&&!strokes.length)
  // Only the strokes actually emitted as G01 change the second-pass geometry.
  for(const {path,at} of chords.sort((a,b)=>b.at-a.at)){
    assert(path[at]==='ARC');path.splice(at,2,'L')
  }
  return chords.length
}

function drills(file:string,expected:Hole[]){
  const body=lines(file),tools=new Map<string,number>()
  assert.deepEqual(body.filter(c=>c.startsWith(';TYPE=')),[';TYPE=PLATED'])
  const code=body.filter(c=>!c.startsWith(';'))
  assert(code.shift()==='M48'&&code.shift()==='METRIC,LZ,0000.00000'&&code.pop()==='M30')
  while(code[0]?.startsWith('T')){
    const t=/^(T\d+)C(\d+(?:\.\d+)?)$/.exec(code.shift()!)
    assert(t&&!tools.has(t[1])&&+t[2]>0);tools.set(t[1],+t[2])
  }
  assert(code.shift()==='%'&&code.shift()==='G05'&&code.shift()==='G90')
  let diameter:number|undefined
  for(const cmd of code){
    if(tools.has(cmd)){diameter=tools.get(cmd);continue}
    const hit=/^X(-?\d+(?:\.\d+)?)Y(-?\d+(?:\.\d+)?)$/.exec(cmd)
    assert(hit&&diameter)
    consume(expected,p=>near(+hit[1],p.x)&&near(+hit[2],p.y)&&p.hole!==null&&near(diameter!,p.hole))
  }
  assert(!expected.length)
}

function probeRows({fields,rows}:{fields:string[],rows:unknown[][]},required:string[]){
  assert(Array.isArray(fields)&&Array.isArray(rows)&&new Set(fields).size===fields.length)
  const keys=required.map(k=>fields.indexOf(k))
  assert(keys.every(i=>i>=0))
  const grouped=new Map<string,unknown[][]>()
  for(const row of rows){
    assert(Array.isArray(row)&&row.length===fields.length)
    const [name,...values]=keys.map(i=>row[i])
    assert(typeof name==='string')
    const group=grouped.get(name)??[];group.push(values);grouped.set(name,group)
  }
  return grouped
}

// The SDK quantizes pad positions and sizes to 0.1 mil. The probe reports 0.001 mil.
// Refine only those rounded fields, then compare all artwork to the same precise copy.
function measurement(value:unknown,sdk:number,padField=false){
  const step=padField&&Number.isInteger(sdk*10)?0.1:0.001
  assert(typeof value==='number'&&Number.isFinite(value)&&Math.abs(value-sdk)<=step/2+1e-9)
  return value
}

function probe(file:string,parts:PcbPart[]){
  const data=JSON.parse(file);assert(data.lengthUnit==='mil')
  const components=probeRows(data.components,['COMPONENT_NAME','LAYER','X_COORDINATE','Y_COORDINATE','ANGLE'])
  const pins=probeRows(data.pins,['PIN_NAME','PIN_X','PIN_Y','LAYER','PIN_TYPE','NET_NAME','PAD_SHAPE',
    'PAD_SIZEX','PAD_SIZEY','HOLE_SIZE','HOLE_LEN','PAD_ANGLE'])
  const measured=structuredClone(parts),names=new Set(parts.flatMap(p=>p.pads.map(a=>a.net)))
  const anonymous=new Set<string>()
  for(const p of measured){
    const rows=components.get(p.ref),side=p.layer===1?'T':'B'
    assert(rows?.length===1);components.delete(p.ref)
    const [face,cx,cy,rotation]=rows[0]
    assert(face===side&&typeof rotation==='number'&&(rotation-p.rotation)%360===0)
    measurement(cx,p.x);measurement(cy,p.y)
    for(const a of p.pads){
      const key=p.ref+'_'+a.number,entries=pins.get(key)
      assert(entries?.length===(a.plated?2:1));pins.delete(key)
      if(a.plated)assert.deepEqual(entries[0],entries[1])
      const [x,y,layer,type,net,shape,w,h,hole,length,angle]=entries[0]
      assert(layer===side&&type===(a.plated?'DIP':'SMD'))
      // The flight tester assigns one private NET_n per unconnected pad. No two
      // unconnected pads may share a label, including with an intentional net.
      if(a.net===''){
        assert(typeof net==='string'&&!names.has(net)&&!anonymous.has(net));anonymous.add(net)
      }else assert(net===a.net)
      assert(shape==={RECT:'R',ELLIPSE:'C',OVAL:'O'}[a.shape]&&typeof angle==='number'&&(angle-a.rotation)%360===0)
      assert(hole===length)
      if(a.hole===null)assert(hole===0)
      else a.hole=measurement(hole,a.hole)
      a.x=measurement(x,a.x,true);a.y=measurement(y,a.y,true)
      a.w=measurement(w,a.w,true);a.h=measurement(h,a.h,true)
      assert(a.w>0&&a.h>0&&(a.hole===null||a.hole>0&&a.hole<Math.min(a.w,a.h)))
    }
  }
  for(let i=1;i<=anonymous.size;i++)assert(anonymous.has('NET_'+i))
  assert(!components.size&&!pins.size)
  return measured
}

// A custom stencil replaces a suppressed pad aperture. Its geometry must come
// from the placed footprint, never from the Gerber being validated.
function openings(side:PcbPad[],layer:1|2,evidence?:MaskEvidence[]){
  const masks:Flash[]=[],stencil:Flash[]=[],regions:Region[]=[]
  for(const p of side){
    const index=evidence?.findIndex(m=>m.padId===p.id&&m.layer===layer)
    assert(index===undefined||index>=0)
    const {solderMil,pasteMil,polygon}=evidence?evidence.splice(index!,1)[0]:{solderMil:2,pasteMil:0,polygon:undefined}
    assert(Number.isFinite(solderMil)&&solderMil>0&&Number.isFinite(pasteMil))
    masks.push(pad(p,solderMil))
    if(polygon===undefined){
      assert(pasteMil===0)
      if(!p.plated)stencil.push(pad(p))
      continue
    }
    assert(!p.plated&&-2*pasteMil>=Math.max(p.w,p.h)&&Array.isArray(polygon)&&polygon.length>=3&&polygon.length<=512)
    const ring=polygon.slice(),a=ring[0],b=ring.at(-1)!
    if(a.x!==b.x||a.y!==b.y)ring.push(a)
    const path:Path=ring.flatMap(({x,y})=>[x,y]);path.splice(2,0,'L')
    const [shape]=pieces({id:p.id,fill:true,lineWidth:0,path:[path]},1e-6)
    assert(side.every(q=>shape.contains(q)===(q===p)))
    regions.push([ring])
  }
  return {masks,stencil,regions}
}

type Artwork=Copper & {parts:PcbPart[],board:RouteInput['board'],width:number,order:number[]}

/** Compare artwork only. The two entry points separately verify their own stack and return geometry. */
export function compareArtwork<T extends {poured:{layer:number,fills:PourFill[]}[]}>(files:Map<string,string>,
  {parts,board,width,order,lines:traces,vias}:Artwork,raw:T,masks?:MaskEvidence[]){
  const observation=structuredClone(raw),{poured}=observation,inner=order.slice(1,-1)
  let chords=0
  assert([2,4,6,8].includes(order.length))
  assert.deepEqual(order,[1,...inner.map((_,i)=>15+i),2])
  assert.deepEqual(poured.map(p=>p.layer).sort((a,b)=>a-b),inner.length?inner:order)
  assert(masks===undefined||Array.isArray(masks))
  const layersByExt=new Map<string,string>(),pending=masks?.slice()
  const through='Drill_PTH_Through.DRL',viaFile='Drill_PTH_Through_Via.DRL',test='FlyingProbeTesting.json'
  const measured=probe(files.get(test)!,parts),pads=measured.flatMap(p=>p.pads),holes=pads.filter(p=>p.plated)
  for(const [name,value] of files){
    if([through,viaFile,test,'PCB下单必读.txt'].includes(name))continue
    const ext=/^[^./]+\.(GTL|GBL|GKO|GTS|GBS|GTP|GBP|GTO|GBO|GDL|GDD|G[1-6])$/.exec(name)?.[1]
    if(ext?.length===2)assert(+ext[1]<=inner.length&&name===`Gerber_InnerLayer${ext[1]}.${ext}`)
    assert(ext&&!layersByExt.has(ext));layersByExt.set(ext,value)
  }
  for(const [index,layer] of order.entries()){
    const copper=layer===1?'GTL':layer===2?'GBL':`G${index}`
    const side=pads.filter(p=>p.layer===layer||p.plated),smd=side.filter(p=>!p.plated)
    const flashes=side.map(p=>pad(p))
    for(const v of vias)flashes.push({shape:'C',w:v.diameter,h:v.diameter,x:v.x,y:v.y})
    const strokes:Stroke[]=traces.filter(l=>l.layer===layer),regions:Region[]=[]
    const child=poured.find(p=>p.layer===layer)
    if(child)assert(child.fills.length)
    for(const {fill,lineWidth:width,path} of child?.fills??[]){
      assert(path.length&&typeof fill==='boolean'&&(fill?width===0||width===8:width>0))
      if(fill)regions.push(path.map(r=>fillRing(r,width,strokes)))
      else for(const points of path.map(readContour))for(let i=1;i<points.length;i++){
        const {x:x1,y:y1}=points[i-1],{x:x2,y:y2}=points[i]
        strokes.push({x1,y1,x2,y2,width})
      }
    }
    const file=layersByExt.get(copper)!,headers=lines(file).filter(l=>/^G04\s+Layer/i.test(l))
    if(inner.length||headers.length){
      // LCEDA's inner file suffix is the physical inner index, not the numeric SDK layer ID.
      const title=layer===1?'TopLayer':layer===2?'BottomLayer':`InnerLayer${index}`
      assert(headers.length===2&&headers[0]===`G04 Layer: ${title}*`)
      const ids=/^G04 Layer Configs: (\d+(?:,\d+)*)\*$/.exec(headers[1])
      assert(ids);assert.deepEqual(ids[1].split(',').map(Number).filter(id=>id===1||id===2||id>=15&&id<=44),order)
    }
    chords+=compareLayer(file,flashes,strokes,regions)
    if(layer!==1&&layer!==2)continue
    const [mask,paste]=layer===1?['GTS','GTP']:['GBS','GBP']
    const artwork=openings(side,layer,pending)
    if(side.length||layersByExt.has(mask))compareLayer(layersByExt.get(mask)!,artwork.masks,[])
    if(smd.length||layersByExt.has(paste))compareLayer(layersByExt.get(paste)!,artwork.stencil,[],artwork.regions)
  }
  assert(!pending?.length)
  const {minX,minY,maxX,maxY}=board
  const corners=[[minX,maxY],[maxX,maxY],[maxX,minY],[minX,minY],[minX,maxY]]
  compareLayer(layersByExt.get('GKO')!,[],corners.slice(1).map(([x2,y2],i)=>({x1:corners[i][0],y1:corners[i][1],x2,y2,width})))
  if(holes.length||vias.length||files.has(through))drills(files.get(through)!,[...holes,...vias])
  if(vias.length||files.has(viaFile))drills(files.get(viaFile)!,[...vias])
  return {parts:measured,observation,chords}
}

/** The original two-face workflow must never consume a multilayer board or archive. */
export function compareGerber(files:Map<string,string>,board:GroundedBoard,masks?:MaskEvidence[]){
  const {placed:{placement:{snapshot:{layers,parts}},request,outline},ground,lines}=board
  assert.deepEqual(layers,{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null})
  return compareArtwork(files,{parts,board:request.board,width:outline.width,order:[1,2],lines,vias:[...board.vias,...ground.stitches]},
    ground.observation,masks)
}
