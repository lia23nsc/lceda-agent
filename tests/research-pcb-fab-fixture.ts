import assert from 'node:assert/strict'
import {buildZip} from '../src/lib/eprj3/epro2.ts'
import type {GroundedBoard} from '../src/agents/research/pcb-pour.ts'
import type {StackRoutedBoard} from '../src/agents/research/pcb-stack-route-run.ts'

export const zip=(entries:Record<string,string>)=>buildZip(Object.entries(entries).map(([name,value])=>({name,data:Buffer.from(value)})))
export const mm=(n:number)=>(n*0.0254).toFixed(5)
export const xy=(x:number,y:number)=>`G01X${Math.round(x*2540)}Y${Math.round(y*2540)}`
export const format=(body:string)=>`G04 Example*\n%FSLAX45Y45*%\n%MOMM*%\n${body}\nM02*\n`
const roundRect='%AMRoundRect*1,1,$1,$2,$3*1,1,$1,$4,$5*1,1,$1,0-$2,0-$3*1,1,$1,0-$4,0-$5*20,1,$1,$2,$3,$4,$5,0*20,1,$1,$4,$5,0-$2,0-$3,0*20,1,$1,0-$2,0-$3,0-$4,0-$5,0*20,1,$1,0-$4,0-$5,$2,$3,0*4,1,4,$2,$3,$4,$5,0-$2,0-$3,0-$4,0-$5,$2,$3,0*%'

// A geometry-only fixture supplies the same export inputs without claiming an EDA session.
type StackArtwork={observed:StackRoutedBoard['observed'],placed:{placement:StackRoutedBoard['input']['placement'],
  request:Pick<StackRoutedBoard['input'],'board'>}}
export function packageData(board:GroundedBoard|StackArtwork){
  const {placed}=board,stack='observed' in board
  const {lines,vias:drilled}=stack?board.observed:board
  const {poured,stitches}=stack?board.observed:{...board.ground.observation,stitches:board.ground.stitches}
  const vias=[...drilled,...stitches]
  const {parts}=placed.placement.snapshot,{minX,minY,maxX,maxY}=placed.request.board
  const pads=parts.flatMap(p=>p.pads),pth=pads.filter(a=>a.hole)
  function artwork(layer:number,kind:'mask'|'paste'|'copper'='copper'){
    const ap:string[]=[],cmd:string[]=[]
    const put=(tool:string,body:string)=>{
      const id=ap.length+10;ap.push(`%ADD${id}${tool}*%`);cmd.push(`G54D${id}*`,body)
    }
    const expansion=kind==='mask'?4:0
    for(const p of pads.filter(p=>p.layer===layer||kind!=='paste'&&p.plated)){
      const [w,h]=p.rotation%180?[p.h,p.w]:[p.w,p.h],d=(p.round??0)*Math.min(w,h)/100
      const a=mm((w-d)/2),b=mm((h-d)/2)
      const tool=p.shape==='ELLIPSE'?'C,'+mm(w+expansion):p.shape==='OVAL'?`O,${mm(w+expansion)}X${mm(h+expansion)}`:
        d+expansion?`RoundRect,${mm(d+expansion)}X-${a}X-${b}X-${a}X${b}`:`R,${mm(w)}X${mm(h)}`
      put(tool,xy(p.x,p.y)+'D03*')
    }
    if(kind==='copper'){
      for(const f of poured.find(p=>p.layer===layer)?.fills??[]){
        const paths=f.path.map(p=>{
          const coords=p.filter(v=>typeof v==='number'),points:string[]=[]
          while(coords.length)points.push(xy(coords.shift()!,coords.shift()!)+(points.length?'D01*':'D02*'))
          return points.join('\n')
        })
        if(f.fill)cmd.push('G36*',...paths,'G37*')
        if(!f.fill||stack&&f.lineWidth)put('C,'+mm(f.lineWidth),paths.join('\n'))
      }
      for(const v of vias)put('C,'+mm(v.diameter),xy(v.x,v.y)+'D03*')
      for(const l of lines.filter(l=>l.layer===layer))put('C,'+mm(l.width),xy(l.x2,l.y2)+'D02*\n'+xy(l.x1,l.y1)+'D01*')
    }
    if(ap.some(a=>a.includes('RoundRect')))ap.unshift(roundRect)
    return format([...ap,'G75*',...cmd].join('\n'))
  }
  function drill(holes:{x:number,y:number,hole:number|null}[]){
    const tools=holes.map((a,i)=>`T0${i+1}C${mm(a.hole!)}`),hits=holes.map((a,i)=>`T0${i+1}\nX${mm(a.x)}Y${mm(a.y)}`)
    return [';TYPE=PLATED','M48','METRIC,LZ,0000.00000',...tools,'%','G05','G90',...hits,'M30'].join('\n')
  }
  const outline=[[minX,maxY],[maxX,maxY],[maxX,minY],[minX,minY],[minX,maxY]].map(([x,y],i)=>xy(x,y)+(i?'D01*':'D02*'))
  const pins=parts.flatMap(p=>p.pads.flatMap(a=>{
    const row=[p.ref+'_'+a.number,a.x,a.y,p.layer===1?'T':'B',a.plated?'DIP':'SMD',a.net,
      {RECT:'R',OVAL:'O',ELLIPSE:'C'}[a.shape],a.w,a.h,a.hole??0,a.hole??0,a.rotation]
    return a.plated?[row,row]:[row]
  }))
  const gerber:Record<string,string>={
    'Gerber_TopLayer.GTL':artwork(1),'Gerber_BottomLayer.GBL':artwork(2),
    'Layer.GTS':artwork(1,'mask'),'Layer.GBS':artwork(2,'mask'),'Layer.GTP':artwork(1,'paste'),
    'Gerber_BoardOutlineLayer.GKO':format('%ADD10C,0.254*%\nG75*\nG54D10*\n'+outline.join('\n')),
    'Drill_PTH_Through.DRL':drill([...pth,...vias]),'Drill_PTH_Through_Via.DRL':drill(vias),
    'FlyingProbeTesting.json':JSON.stringify({lengthUnit:'mil',
      components:{fields:['COMPONENT_NAME','LAYER','X_COORDINATE','Y_COORDINATE','ANGLE'],
        rows:parts.map(p=>[p.ref,p.layer===1?'T':'B',p.x,p.y,p.rotation])},
      pins:{fields:['PIN_NAME','PIN_X','PIN_Y','LAYER','PIN_TYPE','NET_NAME','PAD_SHAPE','PAD_SIZEX','PAD_SIZEY','HOLE_SIZE','HOLE_LEN','PAD_ANGLE'],rows:pins}})
  }
  if(stack){
    const order=placed.placement.snapshot.layers.copperOrder!
    order.slice(1,-1).forEach((layer,i)=>{gerber[`Gerber_InnerLayer${i+1}.G${i+1}`]=artwork(layer)})
    for(const [key,value] of Object.entries(gerber))if(/\.(GTL|GBL|G\d+)$/.test(key)){
      const name=key.slice(7,key.indexOf('.'))
      gerber[key]=`G04 Layer: ${name}*\nG04 Layer Configs: ${order},3,4,5,6,7,8,9,10,11,13,14,56*\n`+value
    }
  }
  if(pads.some(p=>p.layer===2))gerber['Layer.GBP']=artwork(2,'paste')
  const values:string[]=[],rows=[['Quantity','Designator','Footprint','Manufacturer Part','Manufacturer','Supplier Part','Supplier'],
    ...parts.map(({ref},i)=>[1,ref,'PKG',ref,'Example','C'+(i+1),'LCSC'])]
  const cells=rows.map((row,i)=>`<row r="${i+1}">`+row.map((v,j)=>{
    const key=String.fromCharCode(65+j)+(i+1),s=typeof v==='string'
    return `<c r="${key}"${s?' t="s"':''}><v>${s?values.push(v)-1:v}</v></c>`
  }).join('')+'</row>').join('')
  const bom:Record<string,string>={
    '[Content_Types].xml':'<Types/>','_rels/.rels':'<Relationships/>',
    'xl/workbook.xml':'<workbook><sheets><sheet sheetId="1" name="bomxlsx" state="visible" r:id="rId4"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId4" Type="example/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml':'<sst>'+values.map(v=>`<si><t>${v}</t></si>`).join('')+'</sst>',
    'xl/worksheets/sheet1.xml':`<worksheet><sheetData>${cells}</sheetData></worksheet>`
  }
  const pick=['Designator\tDevice\tFootprint\tMid X\tMid Y\tRef X\tRef Y\tPad X\tPad Y\tPins\tLayer\tRotation\tSMD\tSupplier',
    ...parts.map(({ref,x,y,pads,rotation,layer})=>{
      const first=pads.find(a=>a.number==='1')!
      return [ref,ref,'PKG',...[x,y,x,y,first.x,first.y].map(n=>(n*0.0254).toFixed(3)+'mm'),
        pads.length,layer===1?'T':'B',rotation,first.hole?'No':'Yes','LCSC'].map(v=>`"${v}"`).join('\t')
    })].join('\r\n')
  return {gerber,bom,pick}
}

export function mockManufacture(f:{pads:object[],eda:object},data:ReturnType<typeof packageData>,
  file:(name:string,b:Buffer)=>Blob,changedMask=()=>false){
  for(const p of f.pads)Object.assign(p,{solderMaskAndPasteMaskExpansion:{topSolderMask:2,bottomSolderMask:2,topPasteMask:0,bottomPasteMask:0}})
  const lib_Footprint={getDocumentSource:(uuid:string)=>{
    const header=uuid==='fJ1',size=header?60:12
    const meta='{"type":"META","id":"META"}||{"title":"PKG"}|\n'
    return meta+['1','2'].map(num=>JSON.stringify({type:'PAD',id:'p'+num})+'||'+JSON.stringify({num,layerId:header?12:1,
      centerX:(num==='1'?-1:1)*(header?50:20),centerY:0,padAngle:0,defaultPad:{padType:'RECT',width:size,height:size},
      topSolderExpansion:changedMask()?1.95:2,bottomSolderExpansion:2,topPasteExpansion:0,bottomPasteExpansion:0})+'|').join('\n')
  }}
  Object.assign(f.eda,{lib_Footprint,pcb_ManufactureData:{
    getGerberFile:(_name:string,_color:boolean,unit:string,...options:unknown[])=>{
      assert.equal(unit,'mm');assert(!JSON.stringify(options).includes('TearDrop'))
      return file('gerber',zip(data.gerber))},
    getBomFile:(_name:string,type:string)=>{assert.equal(type,'xlsx');return file('bom',zip(data.bom))},
    getPickAndPlaceFile:()=>file('pickplace',Buffer.from('\ufeff'+data.pick,'utf16le'))
  }})
}
