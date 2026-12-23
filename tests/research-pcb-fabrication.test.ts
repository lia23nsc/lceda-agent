import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{type TestContext} from 'node:test'
import {buildZip} from '../src/lib/eprj3/epro2.ts'
import {exportFabrication,readFabArchive,verifyFabrication} from '../src/agents/research/pcb-fabrication.ts'
import {compareGerber,type MaskEvidence} from '../src/agents/research/pcb-fabrication-copper.ts'
import {comparePick} from '../src/agents/research/pcb-fabrication-parts.ts'
import {buildPcb} from '../src/agents/research/pcb-project.ts'
import {currentBasis} from '../src/agents/research/pcb-current-source.ts'
import type {GroundedBoard} from '../src/agents/research/pcb-pour.ts'
import type {PcbTarget} from '../src/agents/research/pcb-transfer.ts'
import {pourFixture,rect} from './research-pcb-pour-fixture.ts'
import {routeBoard} from './research-pcb-route-fixture.ts'

const zip=(entries:Record<string,string>)=>buildZip(Object.entries(entries).map(([name,value])=>({name,data:Buffer.from(value)})))
const mm=(n:number)=>(n*0.0254).toFixed(5)
const xy=(x:number,y:number)=>`G01X${Math.round(x*2540)}Y${Math.round(y*2540)}`
const format=(body:string)=>`G04 Example*\n%FSLAX45Y45*%\n%MOMM*%\n${body}\nM02*\n`
const roundRect='%AMRoundRect*1,1,$1,$2,$3*1,1,$1,$4,$5*1,1,$1,0-$2,0-$3*1,1,$1,0-$4,0-$5*20,1,$1,$2,$3,$4,$5,0*20,1,$1,$4,$5,0-$2,0-$3,0*20,1,$1,0-$2,0-$3,0-$4,0-$5,0*20,1,$1,0-$4,0-$5,$2,$3,0*4,1,4,$2,$3,$4,$5,0-$2,0-$3,0-$4,0-$5,$2,$3,0*%'

// Re-create only the export formats. All coordinates and net names come from the tested SDK fixture.
function packageData(board:GroundedBoard){
  const {lines,placed}=board,vias=[...board.vias,...board.ground.stitches]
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
      for(const f of board.ground.observation.poured.find(p=>p.layer===layer)!.fills){
        const paths=f.path.map(p=>{
          const coords=p.filter(v=>typeof v==='number'),points:string[]=[]
          while(coords.length)points.push(xy(coords.shift()!,coords.shift()!)+(points.length?'D01*':'D02*'))
          return points.join('\n')
        })
        if(f.fill)cmd.push('G36*',...paths,'G37*')
        else put('C,'+mm(f.lineWidth),paths.join('\n'))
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

async function fixture(t:TestContext,stitched=false){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'agent-fab-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const f=await pourFixture(stitched?rect(30,-365,107,-205):undefined)
  if(stitched)f.policy.maxReturnMil=80
  const r=await f.runPour()
  assert(r.ok,JSON.stringify(r));f.events.length=0
  const data=packageData(r.value),calls:string[]=[],state={fault:''}
  const file=(name:string,b:Buffer)=>{
    calls.push(name)
    if(state.fault==='switched')f.state.project='wrong'
    if(state.fault==='drift')f.traces[0].lineWidth++
    if(state.fault==='replaced'&&name==='bom')writeFileSync(join(dir,'build','fab-pending','gerber.zip'),'other')
    if(state.fault==='timeout')throw Error('private')
    return new Blob([new Uint8Array(b)])
  }
  for(const p of f.pads)Object.assign(p,{solderMaskAndPasteMaskExpansion:{topSolderMask:2,bottomSolderMask:2,topPasteMask:0,bottomPasteMask:0}})
  const lib_Footprint={getDocumentSource:(uuid:string)=>{
    const header=uuid==='fJ1',size=header?60:12
    const meta='{"type":"META","id":"META"}||{"title":"PKG"}|\n'
    return meta+['1','2'].map(num=>JSON.stringify({type:'PAD',id:'p'+num})+'||'+JSON.stringify({num,layerId:header?12:1,
      centerX:(num==='1'?-1:1)*(header?50:20),centerY:0,padAngle:0,defaultPad:{padType:'RECT',width:size,height:size},
      topSolderExpansion:state.fault==='mask'&&calls.length?1.95:2,bottomSolderExpansion:2,topPasteExpansion:0,bottomPasteExpansion:0})+'|').join('\n')
  }}
  Object.assign(f.eda,{lib_Footprint,pcb_ManufactureData:{
    getGerberFile:(_name:string,_color:boolean,unit:string,...options:unknown[])=>{
      assert.equal(unit,'mm');assert(!JSON.stringify(options).includes('TearDrop'))
      return file('gerber',zip(data.gerber))},
    getBomFile:(_name:string,type:string)=>{assert.equal(type,'xlsx');return file('bom',zip(data.bom))},
    getPickAndPlaceFile:()=>file('pickplace',Buffer.from('\ufeff'+data.pick,'utf16le'))
  }})
  const {target,read,record}=f,run=(root=dir)=>exportFabrication(target,r.value,root,{read,record})
  return {...f,run,board:r.value,data,calls,dir,stateFab:state,output:join(dir,'build','fab')}
}

test('首个制造文件读取时新增差分登记，不再导出其余文件',async t=>{
  const f=await fixture(t)
  Object.assign(Reflect.get(f.eda,'pcb_Drc'),{getAllDifferentialPairs:()=>f.calls.length?[{name:'D',positiveNet:'P',negativeNet:'N'}]:[]})
  const result=await f.run()
  assert(!result.ok&&result.issues[0].code==='DIFFERENTIAL_REQUIRED')
  assert.equal(f.calls.length,1);assert(!existsSync(f.output))
})

test('未经铺铜核验或缺少补地孔记录时，导出前拒绝，不读写工程或创建目录',async t=>{
  for(const key of ['ground','stitches']){
    const f=await fixture(t)
    Reflect.deleteProperty(key==='ground'?f.board:f.board.ground,key)
    const result=await f.run();assert(!result.ok,key)
    assert.deepEqual(f.events,[]);assert.deepEqual(f.calls,[]);assert(!existsSync(join(f.dir,'build')))
  }
})

test('v3 仅在重开核实后记录供电预算，缺工艺仍可导出，制造文件与实板结论独立',async t=>{
  for(const fault of ['ok','missing-budget','drift','timeout']){
    const f=await fixture(t),{eda,state,target,rules,request:{board,ports}}=f,initial=await routeBoard()
    // Reset the manufacturing fixture to the blank PCB presented by the first session.
    const pads=f.pads.splice(0),attrs=f.attrs.splice(0)
    initial.pads.forEach((p,i)=>Object.assign(pads[i],p))
    for(const list of [f.components,f.lines,f.traces,f.vias,f.pours,f.poured])list.length=0
    Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
    Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
      getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
      openProject:(id:string)=>{state.project=id;state.active='a';return true}})
    Object.assign(eda.pcb_Document,{importChanges:()=>{
      f.components.push(...initial.components);f.pads.push(...pads);f.attrs.push(...attrs);return true
    }})
    const rail='VCC',evidenceIds=['power'],budget={regulators:[],caps:['C1'],branches:[],
      rails:[{ref:'J1',rail,loadMa:30,limitMa:50,remainingMa:20,minMv:3200,maxMv:3400,evidenceIds}],
      loads:[{ref:'U1',rail,loadMa:30,lowerHeadroomMv:1200,upperHeadroomMv:200,evidenceIds}]}
    const original=structuredClone(budget),dir=join(f.dir,'pcb'),file=join(dir,'pcb-current.json')
    let active='',round=0
    const io={list:async()=>active?[{sessionId:active,status:'alive'}]:[],
      open:async()=>{assert(!active&&!existsSync(file));state.project='';budget.rails[0].limitMa++
        if(++round===4&&fault==='drift')f.traces[0].startX++
        return active='test'+round},
      close:async(id:string)=>{assert.equal(id,active);active='';return {sessionId:id,status:'closed'}},
      invoke:async(id:string,code:string)=>{assert.equal(id,active);return f.read(code)}}
    if(fault==='timeout')f.stateFab.fault=fault
    const result=await buildPcb({...target,binding:{...target.binding,pcbUuid:target.pcbUuid}},
      {board,ports,rules,ground:f.policy},dir,io,fault==='missing-budget'?undefined:budget)
    assert.equal(round,4,JSON.stringify(result.ok?'':result.issues));assert(!active)
    assert.equal(result.ok,fault==='ok'||fault==='missing-budget',JSON.stringify(result.ok?'':result.issues))
    assert(!existsSync(join(dir,'pcb-pass.json')));assert.equal(existsSync(join(dir,'pcb-files-verified.json')),result.ok)
    assert.equal(existsSync(file),fault!=='drift')
    if(fault==='drift'){assert.deepEqual(f.calls,[]);continue}
    const raw=JSON.parse(readFileSync(file,'utf8'))
    assert.equal(raw.pcbUuid,target.pcbUuid);assert.deepEqual(raw.budget,fault==='missing-budget'?null:original)
    assert.equal(raw.summary.status,'UNVERIFIED');assert(!raw.estimate.ok)
    if(!result.ok){assert.deepEqual(f.calls,['gerber']);continue}
    assert('fabrication' in result.value)
    const {current,physical,fabrication,...grounded}=result.value
    assert.equal(physical,'UNVERIFIED');assert.deepEqual(current,raw.summary);assert.equal(fabrication.files.length,3)
    if(fault==='missing-budget'){assert.equal(raw.basis,null);continue}
    const basis=currentBasis(grounded,original);assert(basis.ok);assert.deepEqual(raw.basis,basis.value)
    assert.equal(current.issues[0].code,'SOURCE_UNVERIFIED')
  }
})

test('导出前后封装漂移、历史证据被改或离线改成差分脚，禁止出具制造合格结果',async t=>{
  const f=await fixture(t),result=await f.run();assert(result.ok)
  const pin=f.target.input.design.compiled.mapping.get('U1')!.pins[0]
  pin.label='CANH';const check=await verifyFabrication(f.target,f.board,f.dir,result.value)
  assert(!check.ok&&check.issues[0].code==='DIFFERENTIAL_REQUIRED')
  const different=await fixture(t);different.stateFab.fault='mask';assert(!(await different.run()).ok)
  const file=join(f.dir,'build','pcb-mask-source.json')
  pin.label='VCC';writeFileSync(file,'{}');assert(!(await verifyFabrication(f.target,f.board,f.dir,result.value)).ok)
})

test('原理图、布线、官方检查、导出中换板或超时失败时不交付，不重放',async t=>{
  for(const fault of ['erc','rat','drc','detailed','stale','switched','timeout','drift']){
    const f=await fixture(t);f.state.fault=fault;f.stateFab.fault=fault
    if(fault==='stale')f.board.lines[0].net='OTHER'
    const got=await f.run();assert(!got.ok,fault);assert(!existsSync(f.output),fault)
    assert.equal(f.calls.length,fault==='drift'?3:['switched','timeout'].includes(fault)?1:0,fault)
    assert.deepEqual(f.writes(),[]);assert.doesNotMatch(JSON.stringify(got),/private/)
  }
})

test('拒绝铜层、线宽、孔表、过孔、板框、逐脚、压缩包或未知铜内容的缺失与冲突',async t=>{
  const top='Gerber_TopLayer.GTL',bottom='Gerber_BottomLayer.GBL',hole='Drill_PTH_Through.DRL'
  for(const change of [(g:Record<string,string>)=>{delete g[bottom]},g=>g['extra.GIN1']=g[top],g=>g['more.GTL']=g[top],
    g=>g[top]=g[top].replace('D01*','D02*'),g=>g[bottom]=g[bottom].replace('D03*','D02*'),
    g=>g[top]=g[top].replace(/C,[0-9.]+/g,'C,0.002'),g=>g[top]=g[top].replace('M02*','G36*\nM02*'),
    g=>g[top]=g[top].replace('M02*','G01X1Y2D03*\nM02*'),g=>g['other.DRL']=g[hole],g=>g[hole]=g[hole].replace('PLATED','NONPLATED'),
    g=>g[hole]=g[hole].replace(/T01C[\d.]+/,'T01C0.2'),g=>g['Drill_PTH_Through_Via.DRL']=g[hole],
    g=>g['Gerber_BoardOutlineLayer.GKO']=g['Gerber_BoardOutlineLayer.GKO'].replace('X0Y0','X9Y0'),
    g=>g['FlyingProbeTesting.json']=g['FlyingProbeTesting.json'].replace('VCC','GND'),g=>g['../ghost.txt']='x'] as ((g:Record<string,string>)=>void)[]){
    const f=await fixture(t);change(f.data.gerber)
    assert(!(await f.run()).ok,String(change));assert(!existsSync(f.output))
  }
})

test('逐盘检查两面阻焊开口、圆角宏、钢网与通孔和过孔盖油',async t=>{
  const {board,data:{gerber:g}}=await fixture(t)
  const check=(changes:Record<string,string>)=>compareGerber(new Map(Object.entries({...g,...changes})),board)
  const top='Layer.GTS',bottom='Layer.GBS',paste='Layer.GTP'
  check({})
  const invalid:Record<string,string>[]=[
    {[top]:g[top].replace(/G01X\d+/,'G01X42')},{[bottom]:g[bottom].replace('D03*','D02*')},
    {[top]:g[top].replace('0.10160','0.10390')},{[top]:g[top].replace('20,1,','20,0,')},
    {[top]:g[top].replace('X-0.15240X0.15240','X0.15240X0.15240')},{[bottom]:g[top]},
    {[paste]:g[paste].replace('D03*','D02*')},{[paste]:g[paste].replace('R,0.30480','R,0.30580')},
    {[paste]:g[paste].replace('M02*',xy(board.vias[0].x,board.vias[0].y)+'D03*\nM02*')},
    {'Layer.GBP':g[paste]},{[bottom]:g[bottom].replace('M02*',xy(board.vias[0].x,board.vias[0].y)+'D03*\nM02*')}
  ]
  for(const change of invalid)assert.throws(()=>check(change))
  check({'Layer.GBP':format('%ADD10C,0.1*%\nG75*\nG54D10*')})
})

test('旋转后的圆角矩形、圆盘和长圆形按实际宽高与圆角、所属面核验',async t=>{
  const {board}=await fixture(t),parts=board.placed.placement.snapshot.parts
  Object.assign(parts[0].pads[0],{rotation:90,w:16,h:10,round:50})
  Object.assign(parts[1].pads[1],{shape:'ELLIPSE',round:undefined})
  parts[2].layer=2;for(const pad of parts[2].pads)pad.layer=2
  Object.assign(parts[2].pads[1],{shape:'OVAL',round:undefined,w:20})
  const files=new Map(Object.entries(packageData(board).gerber))
  compareGerber(files,board)
  parts[0].pads[0].round=40
  assert.throws(()=>compareGerber(files,board))
  parts[0].pads[0].round=50
  files.delete('Layer.GBP');assert.throws(()=>compareGerber(files,board))
})

test('独立封装实证逐面核对阻焊及异形钢网，拒绝遗漏、侵占、错面或错开口',async t=>{
  const {board,data:{gerber:g}}=await fixture(t),pads=board.placed.placement.snapshot.parts.flatMap(p=>p.pads)
  const masks:MaskEvidence[]=pads.flatMap(a=>(a.plated?[1,2]:[a.layer]).map(layer=>({
    layer:layer as 1|2,padId:a.id,solderMil:2,pasteMil:0})))
  const poly=[[150,-244],[160,-244],[160,-241],[157,-241],[157,-237],[160,-237],[160,-234],[150,-234]]
  const region=['G36*',...[...poly,poly[0]].map(([x,y],i)=>xy(x,y)+(i?'D01*':'D02*')),'G37*'].join('\n')
  const key='Layer.GTP',paste=g[key].replace(xy(155,-239)+'D03*',region)
  const mask=g['Layer.GTS'].replace('0.10160','0.10003')
  const check=(e:MaskEvidence[],s=paste,m=mask)=>compareGerber(new Map(Object.entries({...g,[key]:s,'Layer.GTS':m})),board,e)
  const custom=masks[0]
  Object.assign(custom,{solderMil:1.969,pasteMil:-3937,polygon:poly.map(([x,y])=>({x,y}))})
  check(masks);custom.polygon!.push({...custom.polygon![0]});check(masks)
  assert.throws(()=>check(masks,paste,g['Layer.GTS']))
  for(const wrong of [paste.replace(region,''),paste.replace(region,region+'\n'+region),g[key],paste.replace(xy(157,-241),xy(157.002,-241))]){
    assert.throws(()=>check(masks,wrong))
  }
  for(const wrong of [masks.slice(1),masks.slice(0,-1),masks.concat(custom),[{...custom,layer:2 as const},...masks.slice(1)],
    [{...custom,pasteMil:0},...masks.slice(1)],[{...custom,polygon:undefined},...masks.slice(1)]])assert.throws(()=>check(wrong))
  const alien=structuredClone(masks)
  for(const point of alien[0].polygon!)point.x+=40
  assert.throws(()=>check(alien,paste.replace(region,region.replace(/G01X(\d+)/g,(_,n)=>'G01X'+(+n+40*2540)))))
})

test('SDK 仅报一位小数时，用飞针精确值同时核对铜、阻焊、钢网、孔位和贴片坐标',async t=>{
  const f=await fixture(t),exact=structuredClone(f.board),parts=exact.placed.placement.snapshot.parts
  Object.assign(parts[0].pads[0],{x:155.044,y:-239.046,w:11.959,h:12.048})
  Object.assign(parts[1].pads[0],{x:224.954,y:-324.966,w:59.96,h:60.043})
  const data=packageData(exact),original=f.data.gerber
  const check=(edits:Record<string,string>)=>compareGerber(new Map(Object.entries({...data.gerber,...edits})),f.board)
  check({})
  for(const layer of ['Gerber_TopLayer.GTL','Gerber_BottomLayer.GBL','Layer.GTS','Layer.GBS','Layer.GTP',
    'FlyingProbeTesting.json','Drill_PTH_Through.DRL'])assert.throws(()=>check({[layer]:original[layer]}),layer)
  const bad=await fixture(t);bad.data.gerber=data.gerber
  const mismatch=await bad.run();assert(!mismatch.ok);assert.match(JSON.stringify(mismatch),/pickplace/)
  Object.assign(f.data,data)
  const result=await f.run();assert(result.ok,JSON.stringify(result))
  assert.equal(f.board.placed.placement.snapshot.parts[0].pads[0].x,155)
  assert.deepEqual(await verifyFabrication(f.target,f.board,f.dir,result.value),result)
})

test('拒绝飞针孔径、孔长、角度、尺寸或重复行冲突，所有制造文件一致也不能超出 SDK 量化区间',async t=>{
  const f=await fixture(t),g=f.data.gerber,key='FlyingProbeTesting.json'
  for(const [group,row,field,wrong] of [['pins',0,'PAD_SHAPE','C'],['pins',0,'PAD_SIZEX',12.04],['pins',0,'PAD_SIZEY',12.04],
    ['pins',0,'PAD_ANGLE',90],['pins',0,'HOLE_LEN',0.01],['pins',2,'HOLE_SIZE',36.003],['pins',3,'HOLE_LEN',36.002],
    ['pins',2,'PIN_X',225.001],['components',0,'X_COORDINATE',175.03],['components',0,'ANGLE',90]] as const){
    const probe=JSON.parse(g[key]),table=probe[group]
    table.rows[row][table.fields.indexOf(field)]=wrong
    assert.throws(()=>compareGerber(new Map(Object.entries({...g,[key]:JSON.stringify(probe)})),f.board),field)
  }
  for(const edit of [{x:155.051},{y:-239.051},{w:11.949},{h:12.051}]){
    const exact=structuredClone(f.board)
    Object.assign(exact.placed.placement.snapshot.parts[0].pads[0],edit)
    assert.throws(()=>compareGerber(new Map(Object.entries(packageData(exact).gerber)),f.board))
  }
  const high=structuredClone(f.board);high.placed.placement.snapshot.parts[0].pads[0].w=12.023
  assert.throws(()=>compareGerber(new Map(Object.entries(g)),high))
})

test('贯通钻孔和过孔专表逐孔核对，拒绝缺失、重复、错位、槽孔及混用镀孔',async t=>{
  const {board,data:{gerber:g}}=await fixture(t)
  for(const key of ['Drill_PTH_Through_Via.DRL','Drill_PTH_Through.DRL']){
    const s=g[key],hit=s.match(/^X.+$/m)![0]
    for(const value of [null,s.replace(hit,''),s.replace(hit,hit+'\n'+hit),s.replace(hit,'X1.234Y-2.345'),
      s.replace(hit,hit+'G85'+hit),s.replace('PLATED','PLATED\n;TYPE=NONPLATED')]){
      const files=new Map(Object.entries(g))
      if(value===null)files.delete(key);else files.set(key,value)
      assert.throws(()=>compareGerber(files,board),key)
    }
  }
})

test('实心铺铜、独立描边与孔在区域内逐条匹配，拒绝遗漏、重复、跨区和错误绕向',async t=>{
  const {board}=await fixture(t)
  const fill=board.ground.observation.poured[0].fills.find(f=>f.fill)!
  fill.path.push(rect(36,-320,51,-353))
  const files=packageData(board).gerber,key='Gerber_TopLayer.GTL',s=files[key]
  const check=(text:string)=>compareGerber(new Map(Object.entries({...files,[key]:text})),board)
  const region=s.match(/G36\*[\s\S]+?G37\*/)![0]
  const hole=region.slice(region.indexOf(xy(36,-320)),region.indexOf('G37*'))
  const contour=(points:number[][])=>points.map(([x,y],i)=>xy(x,y)+(i?'D01*\n':'D02*\n')).join('')
  const rotated=contour([[51,-320],[51,-353],[36,-353],[36,-320],[51,-320]])
  const backward=contour([[36,-320],[36,-353],[51,-353],[51,-320],[36,-320]])
  check(s);check(s.replace(hole,rotated))
  for(const text of [s.replace(region,''),s.replace(region,region+'\n'+region),s.replace(hole,''),s.replace(hole,backward),
    s.replace(hole,'G37*\nG36*\n'+hole),s.replace('G37*',''),s.replace('D01*\nG37*','D02*\nG37*'),
    s.replace('0.20320','0.15240'),s.replace(/G37\*\nG54D\d+\*\n.*\n.*D01\*/, 'G37*'),
    s.replace(xy(36,-320),xy(37,-320)),s.replace(xy(36,-353),xy(51,-320)),s.replace('G36*','%LPC*%\nG36*')]){
    assert.notEqual(s,text);assert.throws(()=>check(text))
  }
  fill.lineWidth=8;assert.throws(()=>check(s))
})

test('实测双面铺铜用 G36 折线和往返接缝，8 mil 圆弧描边及 10 mil 热焊独立核验',async t=>{
  const {board,data:{gerber}}=await fixture(t)
  const line=(x:number,y:number)=>xy(x,y)+'D01*',move=(x:number,y:number)=>xy(x,y)+'D02*'
  const top='Gerber_TopLayer.GTL',bottom='Gerber_BottomLayer.GBL'
  const quarter=Array.from({length:4},(_,j)=>line(25+10*Math.sin((j+1)*Math.PI/8),15-10*Math.cos((j+1)*Math.PI/8)))
  const half=Array.from({length:6},(_,j)=>line(15-5*Math.cos((j+1)*Math.PI/6),15+5*Math.sin((j+1)*Math.PI/6)))
  const go='G03X88900Y38100I0J25400D01*',back='G02X50800Y38100I12700J0D01*'
  const hole=[line(20,10),line(10,10),line(10,15)],seam=line(5,15),short=line(5.8,5)
  const text=['G36*',move(5,5),short,line(25,5),...quarter,line(35,35),line(5,35),seam,line(10,15),...half,...hole,seam,line(5,5),'G37*',
    'G54D501*',move(5,5),short,line(25,5),go,line(35,35),line(5,35),line(5,5),move(10,15),back,...hole,
    'G54D502*',move(35,25),line(50,25)].join('\n')
  const g={...gerber}
  for(const {layer,fills} of board.ground.observation.poured){
    fills.push({id:'arcs',fill:true,lineWidth:8,path:[[5,5,'ARC',10,5.8,5,'L',25,5,'ARC',90,35,15,'L',35,35,5,35,5,5],
      [10,15,'ARC',-180,20,15,'L',20,10,10,10,10,15]]},{id:'thermal',fill:false,lineWidth:10,path:[[35,25,'L',50,25]]})
    const key=layer===1?top:bottom
    g[key]=g[key].replace('G75*','%ADD501C,0.2032*%\n%ADD502C,0.254*%\nG75*').replace('M02*',text+'\nM02*')
  }
  const check=(edits:Record<string,string>)=>compareGerber(new Map(Object.entries({...g,...edits})),board)
  check({})
  const end=hole[2]+'\n'+seam
  check({[top]:g[top].replace(end,hole[2]+'\n'+end)})
  for(const [before,after] of [[go,''],[back,line(20,15)],[go,go.replace('03','02')],['I0J25400','I3J25400'],
    ['I12700','I12702'],['G75*',''],[seam,line(5,15.01)],[quarter[1],''],[half[2],half[2].replace('38100','38103')],
    ['501C,0.2032','501C,0.2012'],['502C,0.254','502C,0.2549'],[line(50,25),''],[line(10,10),line(10,11)],
    [line(50,25),line(50.0008,25)],['G54D501*\n'+move(5,5)+'\n'+short,'G54D501*\n'+move(5,5)+'\n'+line(5.8008,5)]]){
    assert.notEqual(before,after)
    for(const key of [top,bottom])assert.throws(()=>check({[key]:g[key].replace(before,after)}),before)
  }
  const arc=board.ground.observation.poured[0].fills.at(-2)!.path[0]
  arc[3]=20;assert.throws(()=>check({}))
  // Exported sub-mil chords must be returned for a second clearance and return-path audit.
  arc[3]=12.2;arc[4]=5.9864
  const flattened=g[top].replaceAll(short,line(5.9864,5)),raw=structuredClone(board.ground.observation)
  const result=check({[top]:flattened})
  assert.equal(result.chords,2)
  assert.deepEqual(result.observation.poured[0].fills.at(-2)!.path[0].slice(0,6),[5,5,'L',5.9864,5,'L'])
  assert.deepEqual(board.ground.observation,raw)
  assert.throws(()=>check({[top]:flattened.replace(line(5.9864,5),line(5.9874,5))}))
  arc[4]=6;assert.throws(()=>check({[top]:g[top].replaceAll(short,line(6,5))}))
})

test('有铺铜的工程按实填和回流证据导出并离线重验，导出期间禁止写板',async t=>{
  const f=await fixture(t),result=await f.run()
  assert(result.ok,JSON.stringify(result));assert.equal(result.value.stitches,0)
  assert.deepEqual(f.calls,['gerber','bom','pickplace']);assert.deepEqual(f.writes(),[])
  const check=()=>verifyFabrication(f.target,f.board,f.dir,result.value)
  assert.deepEqual(await check(),result)
  f.board.ground.report.solids++
  result.value.routeSha256=createHash('sha256').update(JSON.stringify(f.board)).digest('hex')
  assert(!(await check()).ok)
  f.board.ground.report.solids--;Reflect.deleteProperty(f.board.ground,'stitches')
  result.value.routeSha256=createHash('sha256').update(JSON.stringify(f.board)).digest('hex')
  assert(!(await check()).ok)
})

test('补地孔两面铜环、镀孔总表、过孔专表完整匹配，保留原布线并独立回验',async t=>{
  const f=await fixture(t,true),{board,data:{gerber:g}}=f,original=structuredClone(board),[stitch]=board.ground.stitches
  assert.equal(board.route.vias.length,1);assert.equal(board.vias.length,1);assert.equal(board.ground.stitches.length,1)
  const result=await f.run();assert(result.ok,JSON.stringify(result))
  assert.deepEqual(board,original);assert.deepEqual(f.writes(),[])
  assert.equal(result.value.stitches,1);assert.equal(result.value.vias,2);assert.equal(result.value.drills,4)
  assert.deepEqual(await verifyFabrication(f.target,board,f.dir,result.value),result)
  for(const layer of ['Gerber_TopLayer.GTL','Gerber_BottomLayer.GBL','Drill_PTH_Through.DRL','Drill_PTH_Through_Via.DRL']){
    const hit=layer.endsWith('DRL')?`X${mm(stitch.x)}Y${mm(stitch.y)}`:xy(stitch.x,stitch.y)+'D03*'
    assert(g[layer].includes(hit))
    for(const replacement of ['',hit+'\n'+hit,hit.replace('X','X1')]){
      const files=new Map(Object.entries(g));files.set(layer,g[layer].replace(hit,replacement))
      assert.throws(()=>compareGerber(files,board),layer)
    }
  }
  for(const change of [{net:'other'},{id:board.vias[0].id},{type:1},{blind:undefined},{hole:10}]){
    const changed=structuredClone(board);Object.assign(changed.ground.stitches[0],change)
    const routeSha256=createHash('sha256').update(JSON.stringify(changed)).digest('hex')
    assert(!(await verifyFabrication(f.target,changed,f.dir,{...result.value,routeSha256})).ok,JSON.stringify(change))
  }
  const stale=await fixture(t,true);stale.vias.pop()
  assert(!(await stale.run()).ok);assert.deepEqual(stale.calls,[])
})

test('物料表和贴片坐标必须覆盖每一位号，实物、数量、装配面、角度和坐标一致',async t=>{
  for(const [key,from,to] of [['strings','Example','OTHER'],['strings','C2','C9'],['strings','U1','C1'],['strings','PKG','XX'],
    ['sheet','<v>1</v></c><c r="B2"','<v>2</v></c><c r="B2"'],['sheet','<v>1','<f>1</f><v>1'],
    ['pick','"T"','"B"'],['pick','"180"','"90"'],['pick','mm','in'],['pick','"U1"','"C1"'],['pick','"PKG"','"XX"'],
    ['pick','"Yes"','"No"'],['pick','"No"','"Yes"'],['pick','"2"','"3"']]){
    const f=await fixture(t),bom=f.data.bom,name=key==='strings'?'xl/sharedStrings.xml':'xl/worksheets/sheet1.xml'
    const change=(s:string)=>{assert(s.includes(from));return s.replace(from,to)}
    if(key==='pick')f.data.pick=change(f.data.pick);else bom[name]=change(bom[name])
    assert(!(await f.run()).ok,key+from);assert(!existsSync(f.output))
  }
})

test('BOM 与贴片表同时写错封装也必须拒绝，按工程封装 UUID 核对每一位号',async t=>{
  for(const swap of [true,false]){
    const f=await fixture(t),{parts}=f.board.placed.placement.snapshot,{bom}=f.data
    const library=Reflect.get(f.eda,'lib_Footprint'),read=library.getDocumentSource
    library.getDocumentSource=(uuid:string)=>read(uuid).replace('PKG','PKG-'+uuid)
    const names=parts.map(p=>'PKG-'+p.footprintUuid)
    if(swap)[names[0],names[1]]=[names[1],names[0]]
    const replace=(s:string)=>{let i=0;return s.replaceAll('PKG',()=>names[i++])}
    bom['xl/sharedStrings.xml']=replace(bom['xl/sharedStrings.xml'])
    f.data.pick=replace(f.data.pick)
    const got=await f.run()
    assert.equal(got.ok,!swap);assert.equal(existsSync(f.output),!swap)
    if(!got.ok)assert.equal(got.issues[0].path,'/pcb/fab/bom')
  }
})

test('贴片核对六个坐标字段和实际装配面，第一脚按编号定位',async t=>{
  const {board,target,data:{pick}}=await fixture(t),{parts}=board.placed.placement.snapshot
  const names=new Map(parts.map(p=>[p.ref,'PKG']))
  const check=(s:string)=>comparePick(Buffer.from('\ufeff'+s,'utf16le'),target,parts,names)
  parts[0].pads.reverse();check(pick)
  const [header,row,...rest]=pick.split('\r\n')
  for(const key of ['Mid X','Mid Y','Ref X','Ref Y','Pad X','Pad Y']){
    const cells=row.split('\t'),column=header.split('\t').indexOf(key)
    cells[column]=cells[column].replace(/-?[\d.]+/,s=>String(-Number(s)))
    assert.throws(()=>check([header,cells.join('\t'),...rest].join('\r\n')),key)
  }
  assert.throws(()=>check(pick.replace('"0"','"36000000000000000001"')),'超长角度转数字后舍入为整圈')
  parts[0].pads[0].layer=2;assert.throws(()=>check(pick))
})

test('双面贴片按 SDK 实际绝对坐标和角度核对，底面不再镜像第一脚或反转角度',async t=>{
  const {board,target}=await fixture(t),p=board.placed.placement.snapshot.parts[0]
  for(const [rotation,dx,dy] of [[0,-20,0],[90,0,-20],[180,20,0],[270,0,20]]){
    Object.assign(p,{layer:2,rotation})
    for(const a of p.pads){
      const sign=a.number==='1'?1:-1
      Object.assign(a,{layer:2,rotation,x:p.x+dx*sign,y:p.y+dy*sign})
    }
    const {gerber,pick}=packageData(board),{parts}=compareGerber(new Map(Object.entries(gerber)),board)
    const names=new Map(parts.map(p=>[p.ref,'PKG'])),entry=`"B"\t"${rotation}"`
    const check=(s:string)=>comparePick(Buffer.from('\ufeff'+s,'utf16le'),target,parts,names)
    check(pick)
    assert.throws(()=>check(pick.replace(entry,`"B"\t"${(rotation+180)%360}"`)))
    assert.throws(()=>check(pick.replace(entry,`"T"\t"${rotation}"`)))
    const before=parts[0].pads[0];before.x-=2*dx;before.y-=2*dy
    assert.throws(()=>check(pick))
  }
})

test('飞针给空网分配独立编号，拒绝短接、冒名、错网及旋转对调',async t=>{
  const {board}=await fixture(t),[p]=board.placed.placement.snapshot.parts
  for(const a of p.pads)a.net=''
  const g=packageData(board).gerber,key='FlyingProbeTesting.json',probe=JSON.parse(g[key])
  const check=(a:string,b:string,angle=0)=>{
    const [r,s]=probe.pins.rows;r[5]=a;s[5]=b;r[11]=angle
    compareGerber(new Map(Object.entries({...g,[key]:JSON.stringify(probe)})),board)
  }
  check('NET_1','NET_2')
  for(const [a,b] of [['NET_1','NET_1'],['NET_1','NET_3'],['NET_1','GND'],['NC','NET_2'],['','NET_2']])assert.throws(()=>check(a,b))
  assert.throws(()=>check('NET_1','NET_2',180))
  board.placed.placement.snapshot.parts[1].pads[0].net='NET_1'
  probe.pins.rows[2][5]=probe.pins.rows[3][5]='NET_1'
  assert.throws(()=>check('NET_1','NET_2'))
})

test('贴片验证沿用原理图放置回执，只认可同库同源、双向唯一的项目封装别名',async t=>{
  const f=await fixture(t),target:PcbTarget=f.target,{parts}=f.board.placed.placement.snapshot
  const names=new Map(parts.map(p=>[p.ref,'PKG'])),page=target.binding.pages[0]
  const check=()=>comparePick(Buffer.from('\ufeff'+f.data.pick,'utf16le'),target,parts,names)
  const ids=(n:number,len:number)=>({libraryUuid:'lib',deviceUuid:(n+1).toString().repeat(len),
    symbolUuid:(n+2).toString().repeat(len),footprintUuid:(n+3).toString().repeat(len)})
  const entries=parts.map((p,i)=>{
    const frozen=ids(3*i,32),instance=ids(3*i,16)
    Object.assign(target.input.design.library.get(p.ref)!,frozen);p.footprintUuid=instance.footprintUuid
    return [p.ref,{componentId:p.id,frozen,instance}] as const
  })
  assert.throws(check)
  page.instances=Object.fromEntries(entries);check()
  const alias=page.instances.C1,source=alias.frozen.footprintUuid
  alias.frozen.footprintUuid='0'.repeat(32);assert.throws(check);alias.frozen.footprintUuid=source
  parts[0].footprintUuid=parts[1].footprintUuid;assert.throws(check)
  alias.instance.footprintUuid=parts[1].footprintUuid;assert.throws(check)
})

test('仓内和旧目录不导出，成功后离线复核三文件的实际路径、大小、摘要及工程',async t=>{
  const f=await fixture(t),blocked=await f.run(process.cwd());assert(!blocked.ok);assert(!f.calls.length)
  const result=await f.run();assert(result.ok,JSON.stringify(result))
  assert.deepEqual(f.calls,['gerber','bom','pickplace']);assert.deepEqual(f.writes(),[])
  const receipt=result.value
  assert.equal(receipt.parts,3);assert.equal(receipt.pads,6);assert.equal(receipt.drills,3);assert.equal(receipt.lines,f.traces.length)
  assert.equal(receipt.files.length,3);assert(receipt.files.every(file=>file.path.startsWith(f.output)&&file.sha256.length===64))
  assert(!(await f.run()).ok);assert.equal(f.calls.length,3)
  const check=()=>verifyFabrication(f.target,f.board,f.dir,receipt)
  assert.deepEqual(await check(),result)
  const file=receipt.files[0],path=file.path,original=readFileSync(path)
  file.bytes++;assert(!(await check()).ok);file.bytes--
  file.path=join(f.dir,'other');assert(!(await check()).ok);file.path=path
  f.board.lines[0].net='changed';assert(!(await check()).ok);f.board.lines[0].net=f.traces[0].net
  f.target.binding.projectId='changed';assert(!(await check()).ok);f.target.binding.projectId='p'
  const uid=f.target.uniqueIds.C1
  f.target.uniqueIds.C1='changed';assert(!(await check()).ok);f.target.uniqueIds.C1=uid
  Object.assign(f.target.binding,{pcbUuid:'other'});assert(!(await check()).ok);Object.assign(f.target.binding,{pcbUuid:f.target.pcbUuid})
  original[0]^=1;writeFileSync(path,original);assert(!(await check()).ok);original[0]^=1;writeFileSync(path,original)
  assert((await check()).ok);linkSync(path,join(f.dir,'alias'));assert(!(await check()).ok)
  const stale=await fixture(t);mkdirSync(stale.output,{recursive:true});assert(!(await stale.run()).ok);assert(!stale.calls.length)
})

test('兼容嘉立创 BOM 的单空格尾行，仅限无内容的空字符串',async t=>{
  for(const value of ['','C99']){
    const f=await fixture(t),{bom}=f.data,s='xl/sharedStrings.xml',w='xl/worksheets/sheet1.xml'
    const index=bom[s].split('<si>').length-1
    bom[s]=bom[s].replace('</sst>',`<si><t>${value}</t></si></sst>`)
    bom[w]=bom[w].replace('</sheetData>',`<row r="5" spans="1:1"><c r="A5" t="s"><v>${index}</v></c></row></sheetData>`)
    assert.equal((await f.run()).ok,!value)
  }
})

test('ZIP 截断、CRC 损坏以及重封并重算摘要的错网均被独立拒绝',async t=>{
  const b=zip({demo:'test'})
  assert.throws(()=>readFabArchive(b.subarray(0,-1)))
  b[34]^=1;assert.throws(()=>readFabArchive(b))
  const f=await fixture(t),result=await f.run();assert(result.ok)
  const file=result.value.files.find(f=>f.kind==='gerber')!,g=f.data.gerber,k='FlyingProbeTesting.json'
  g[k]=g[k].replace('VCC','GND')
  const replacement=zip(g)
  writeFileSync(file.path,replacement);file.bytes=replacement.length;file.sha256=createHash('sha256').update(replacement).digest('hex')
  assert(!(await verifyFabrication(f.target,f.board,f.dir,result.value)).ok)
})

test('导出期间替换已写文件时保留失败批次，不建立正式制造目录',async t=>{
  const f=await fixture(t);f.stateFab.fault='replaced'
  assert(!(await f.run()).ok);assert(!existsSync(f.output));assert(existsSync(join(f.dir,'build','fab-pending')))
})
