/** 独立双层直线或 45° 折线差分试片。仅验证几何、声明和保存重开，不核定阻抗或整板制造。 */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import {checkPairDeclaration} from '../src/agents/research/pcb-differential.ts'
import {pairTrace,planPair,verifyPair,type PairInput} from '../src/agents/research/pcb-pair-route.ts'
import type {Path} from '../src/agents/research/pcb-pour-geometry.ts'
import type {Trace} from '../src/agents/research/pcb-route-check.ts'
import {projectWindow,receipts} from '../src/agents/research/project-window.ts'
import {TWO_LAYER_GUARD_JS,type LayerEvidence} from '../src/lceda/pcb-layers.ts'
import {freshBoardProbe} from '../src/tools/eda.ts'
import {projectGuard} from './pcb-layer-probe.ts'

const pair={name:'PAIR',positiveNet:'PAIR_P',negativeNet:'PAIR_N'}
function coupon(bend:boolean){
  const shift=bend?120:0
  const ports=[['1',160,-210,1,pair.positiveNet],['2',160,-240,1,pair.negativeNet],
    ['3',640,-210-shift,1,pair.positiveNet],['4',640,-240-shift,1,pair.negativeNet],['5',120,-420,2,'GND']] as const
  // Two 45° corners leave about 2 × pitch × tan(22.5°) = 24.85 mil unmatched on each 30 mil pitch lane.
  return {ports,pair,outline:[0,0,'L',800,0,800,-600,0,-600,0,0],rect:[50,-50,'L',750,-50,750,-550,50,-550,50,-50],
    gridMil:0.1,widthMil:8,gapMil:22,gapToleranceMil:0.05,maxSkewMil:0.1,maxUncoupledMil:bend?25:0.1}
}
type Coupon=ReturnType<typeof coupon>
const exclusions=['Component','Via','Pour','Poured','Region','Arc','Attribute','Image','String','Dimension','Object']
type Target={project:string,pcb:string,schematicUuid:string}
type Snapshot={
  pads:{id:string,number:string,net:string,x:number,y:number,layer:1|2,rotation:number,pad:unknown,hole:unknown,parent?:string}[]
  lines:(Trace & {id:string})[],pairs:unknown,unexpected:Record<string,number>,layers:LayerEvidence
  fills:{id:string,net:string,layer:1|2,mode:number,lineWidth:number,path:Path|Path[]}[]
  outlines:{id:string,layer:number,net:null,width:number,path:Path}[]
}
type Report={s:Snapshot,drc:boolean,stable:boolean,detail:{state:string,failedItems:number,totalCount:number,violations:unknown[]},
  rats:{items:unknown[],hasMore:boolean,nextCursor?:string,total?:number}}

// Require each SDK enumeration. An absent primitive API cannot establish an empty inventory.
const observe=`
  const field=(o,k)=>typeof o['getState_'+k]==='function'?o['getState_'+k]():o[k[0].toLowerCase()+k.slice(1)];
  const head=p=>({id:field(p,'PrimitiveId'),net:field(p,'Net'),layer:field(p,'Layer')});
  const snapshot=async()=>{
    await guard();${TWO_LAYER_GUARD_JS}
    const byId=(a,b)=>a.id.localeCompare(b.id),unexpected={};
    for(const k of ${JSON.stringify(exclusions)}){
      const rows=await eda['pcb_Primitive'+k].getAll();if(!Array.isArray(rows))throw Error('inventory');
      unexpected[k]=rows.length;
    }
    const pads=(await eda.pcb_PrimitivePad.getAll()).map(p=>({...head(p),x:field(p,'X'),y:field(p,'Y'),rotation:field(p,'Rotation'),
      number:field(p,'PadNumber'),pad:field(p,'Pad'),hole:field(p,'Hole'),parent:field(p,'ParentComponentPrimitiveId')})).sort(byId);
    const lines=(await eda.pcb_PrimitiveLine.getAll()).map(p=>({...head(p),x1:field(p,'StartX'),y1:field(p,'StartY'),
      x2:field(p,'EndX'),y2:field(p,'EndY'),width:field(p,'LineWidth')})).sort(byId);
    const fills=(await eda.pcb_PrimitiveFill.getAll()).map(p=>{const q=field(p,'ComplexPolygon');
      return {...head(p),mode:field(p,'FillMode'),lineWidth:field(p,'LineWidth'),path:q.getSourceStrictComplex?.()??q.getSource()}});
    const outlines=(await eda.pcb_PrimitivePolyline.getAll()).map(p=>({...head(p),width:field(p,'LineWidth'),path:field(p,'Polygon').getSource()}));
    const pairs=await eda.pcb_Drc.getAllDifferentialPairs();
    await guard();return {pads,lines,fills,outlines,pairs,unexpected,layers:layerEvidence};
  };`

function inventory(s:Snapshot){
  assert.deepEqual(s.layers,{layerCount:2,activeCopper:[1,2],copperOrder:[1,2],issue:null})
  assert.deepEqual(s.unexpected,Object.fromEntries(exclusions.map(k=>[k,0])))
  const ids=[...s.pads,...s.lines,...s.outlines,...s.fills].map(p=>p.id)
  assert(ids.every(id=>typeof id==='string'&&id.trim())&&new Set(ids).size===ids.length)
}

// Each standalone pad is one terminal. No component or footprint identity is inferred from a library.
function pairInput({project,pcb,schematicUuid}:Target,s:Snapshot,requested:Coupon):PairInput{
  const {ports,gridMil,widthMil,gapMil,gapToleranceMil,maxSkewMil,maxUncoupledMil}=requested
  inventory(s)
  assert(checkPairDeclaration(s.pairs,pair).ok)
  assert.equal(s.pads.length,ports.length)
  assert.deepEqual(s.outlines,[{id:s.outlines[0].id,layer:11,net:null,width:10,path:requested.outline}])
  assert.equal(s.fills.length,1)
  const [{layer,id,mode,net,lineWidth,path:raw}]=s.fills
  // v4.1 reports the solid fill's lineWidth as 0.2 mil. Only the undilated region proves coverage.
  assert.deepEqual([layer,mode,net,lineWidth],[2,0,'GND',0.2])
  const path=(Array.isArray(raw[0])?raw:[raw]) as Path[]
  assert.deepEqual(path,[requested.rect])
  const parts:PairInput['snapshot']['parts']=ports.map(([number,x,y,side,name])=>{
    const p=s.pads.find(v=>v.number===number)
    assert(p&&p.parent==null)
    assert.deepEqual([p.x,p.y,p.layer,p.net,p.rotation,p.pad,p.hole],[x,y,side,name,0,['RECT',16,16,0],null])
    return {id:'terminal:'+p.id,ref:'T'+number,footprintUuid:'standalone:'+p.id,layer:side,x,y,rotation:0,
      bbox:{minX:x-8,minY:y-8,maxX:x+8,maxY:y+8},pads:[{id:p.id,x,y,net:p.net,layer:side,number,rotation:0,
        shape:'RECT',w:16,h:16,plated:false,hole:null}]}
  })
  return {gridMil,snapshot:{projectId:project,schematicUuid,pcbUuid:pcb,unit:'mil',layers:s.layers,parts},
    rule:{fact:{source:'rule',value:{pcbUuid:pcb,positive:{net:pair.positiveNet,from:'T1.1',to:'T3.3'},
      negative:{net:pair.negativeNet,from:'T2.2',to:'T4.4'},widthMil,gapMil,
      gapToleranceMil,maxSkewMil,maxUncoupledMil,layer:1,referenceNet:'GND',anchor:'T5.5'}},
      evidenceIds:['coupon-dimensions']},index:new Map([['coupon-dimensions','derived']]),
    plane:{pcbUuid:pcb,layer,net,fill:{id,fill:true,lineWidth,path}}}
}

function geometry(target:Target,s:Snapshot,bend:boolean){
  const input=pairInput(target,s,coupon(bend)),plan=planPair(input)
  assert(plan.ok&&plan.value.lines.length===(bend?6:2))
  const key=({net,layer,width,x1,y1,x2,y2}:Trace)=>JSON.stringify([net,layer,width,...[[x1,y1],[x2,y2]].sort()])
  assert.deepEqual(s.lines.map(pairTrace).map(key).sort(),plan.value.lines.map(key).sort())
  const checked=verifyPair(input,{lines:s.lines,vias:[]})
  assert(checked.ok)
  return checked.value
}

const normalized=(v:Snapshot)=>({...v,lines:v.lines.map(pairTrace)})
export function checkPairReport(target:Target,frozen:Snapshot,{s,drc,detail,rats,stable}:Report,bend=false){
  assert(stable===true&&drc===true&&detail.state==='passed'&&detail.failedItems===0&&detail.totalCount===0)
  assert.deepEqual(detail.violations,[])
  assert.deepEqual(rats.items,[])
  assert(rats.hasMore===false&&rats.nextCursor===undefined&&(rats.total===undefined||rats.total===0))
  assert.deepEqual(normalized(s),normalized(frozen))
  return geometry(target,s,bend)
}

const unchanged=(s:Snapshot)=>`if(JSON.stringify(await snapshot())!==${JSON.stringify(JSON.stringify(s))})throw Error('changed');await guard();`
const terminals=({ports,outline,rect}:Coupon)=>`
  const shape=await eda.pcb_MathPolygon.createPolygon(${JSON.stringify(outline)});await guard();
  if(!await eda.pcb_PrimitivePolyline.create('',11,shape,10,false))throw Error('outline');
  for(const [num,x,y,layer,net] of ${JSON.stringify(ports)}){await guard();
    if(!await eda.pcb_PrimitivePad.create(layer,num,x,y,0,['RECT',16,16,0],net,null))throw Error('pad');}
  const plane=await eda.pcb_MathPolygon.createComplexPolygon(${JSON.stringify(rect)});await guard();
  if(!await eda.pcb_PrimitiveFill.create(2,plane,'GND',0,4,false))throw Error('fill');
  await guard();const registered=await eda.pcb_Drc.createDifferentialPair('PAIR','PAIR_P','PAIR_N');
  return {registered,data:await snapshot()};`
const report=`
  const s=await snapshot();const drc=await eda.pcb_Drc.check(true,false,false);await guard();
  const detail=await eda.pcb_Drc.checkDetailed();await guard();const rats=await eda.pcb_Document.getRatlines();await guard();
  return {s,drc,detail,rats,stable:JSON.stringify(s)===JSON.stringify(await snapshot())};`

/** Only --run <new directory outside the repository> [--bend] can start the two serial sessions. */
export async function runPairProbe(args:string[],offline?:LibrarySession,pause=()=>new Promise<void>(r=>setTimeout(r,8000))){
  assert(args[0]==='--run'&&(args.length===2||args.length===3&&args[2]==='--bend'))
  const bend=args.length===3,requested=coupon(bend)
  const out=drawDirectory(args[1]);assert(out.ok)
  mkdirSync(out.value,{mode:0o700})
  const record=receipts(out.value),io=offline??cliSession(),seen=new Set<string>()
  async function active(){
    const rows=await io.list();assert(Array.isArray(rows))
    return rows.filter(r=>r.status==='alive').map(r=>r.sessionId).sort()
  }
  const original=await active()
  record('requested',requested)
  let stage='start',pending=false,project='',board:Target|undefined,frozen:Snapshot|undefined
  async function run(mode:'create'|'reopen'){
    stage='project-'+mode
    const metrics=await projectWindow(io,seen,value=>{pending=value},async({sessionId,read,reopen,watch})=>{
      assert.deepEqual(await active(),[...original,sessionId].sort())
      if(mode==='create'){
        const name='pair-probe-'+randomUUID().slice(0,12)
        const id=await read(`if(await eda.dmt_Project.getCurrentProjectInfo()!=null||await eda.dmt_Project.getReadyState()!=='notLoaded')throw Error('occupied');
          const name=${JSON.stringify(name)};return await eda.dmt_Project.createProject(name,name);`)
        assert(typeof id==='string'&&id.trim());project=id
        record('created',{project,sessionId})
      }
      // Reopen only the project created by this run. Never read an earlier receipt as a write target.
      watch(()=>`const p=await eda.dmt_Project.getCurrentProjectInfo();return p==null?
        await eda.dmt_Project.getReadyState()==='notLoaded':(p.uuid||p.projectUuid)===${JSON.stringify(project)};`)
      const scope=await reopen(project)
      const found=await read(freshBoardProbe) as {pcbUuid:string,schematicUuid:string,pageUuid:string}
      const target={project,pcb:found.pcbUuid,schematicUuid:found.schematicUuid,pageUuid:found.pageUuid}
      assert(Object.values(target).every(id=>typeof id==='string'&&id.trim()))
      if(board)assert.deepEqual(target,board)
      board=target
      record('opened-'+mode,{...target,sessionId})
      assert(await read(`if(!await (async()=>{${scope}})())throw Error('project');const u=${JSON.stringify(target.pcb)};
        await eda.dmt_EditorControl.openDocument(u);return await eda.dmt_EditorControl.waitForDocumentReady(u,20000);`)===true)
      const guard=projectGuard(project,target.pcb)+'await guard();'
      watch(()=>guard+'return true;')
      async function invoke<T>(label:string,script:string){
        stage=label
        const value=await read(guard+observe+script) as T
        record(label,value)
        return value
      }
      if(mode==='create'){
        const blank=await invoke<Snapshot>('blank','return await snapshot();')
        inventory(blank)
        for(const list of [blank.pads,blank.lines,blank.outlines,blank.fills,blank.pairs])assert.deepEqual(list,[])
        const {registered,data}=await invoke<{registered:boolean,data:Snapshot}>('ports',unchanged(blank)+terminals(requested))
        assert(registered===true);assert.deepEqual(data.lines,[])
        const plan=planPair(pairInput(target,data,requested));record('planned',plan);assert(plan.ok)
        const after=await invoke<Snapshot>('routed',`
          const before=${JSON.stringify(JSON.stringify(data))};let written=0;
          for(const {net,layer,x1,y1,x2,y2,width} of ${JSON.stringify(plan.value.lines)}){
            const now=await snapshot();
            if(now.lines.length!==written++||JSON.stringify({...now,lines:[]})!==before)throw Error('changed');
            await guard();if(!await eda.pcb_PrimitiveLine.create(net,layer,x1,y1,x2,y2,width))throw Error('line');
          }return await snapshot();`)
        assert.deepEqual({...after,lines:[]},data)
        record('checked',geometry(target,after,bend))
        assert(await invoke('save',`${unchanged(after)}const ok=await eda.pcb_Document.save();await guard();return ok===true;`)===true)
        // Saving must preserve line identity and geometry, including both bends.
        const saved=await invoke<Snapshot>('read-saved','return await snapshot();')
        assert.deepEqual(normalized(saved),normalized(after))
        geometry(target,saved,bend)
        frozen=saved;await pause()
      }
      assert(frozen)
      return checkPairReport(target,frozen,await invoke<Report>('read-'+mode,report),bend)
    })
    assert.deepEqual(await active(),original)
    record('closed-'+mode,{...board,metrics})
    return metrics
  }
  try{
    const saved=await run('create'),reopened=await run('reopen')
    assert.deepEqual(saved,reopened)
    const result={scope:bend?'two-layer 45-degree coupon':'two-layer straight coupon',...saved,drc:true,ratlines:0,reopened:true,closed:true}
    record('summary',result)
    return result
  }catch{
    record('stopped',{stage,cleanupPending:pending})
    throw Error('差分试片核对未通过')
  }
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  try{console.log(JSON.stringify(await runPairProbe(process.argv.slice(2))))}
  catch{console.error('差分试片未通过。请核对 --run <仓外新目录> [--bend]、本地回执和窗口状态。');process.exitCode=1}
}
