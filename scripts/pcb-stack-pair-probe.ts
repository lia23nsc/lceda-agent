/** A disposable outer-layer pair over its adjacent inner ground. Readback verifies geometry only. */
import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import {checkPairDeclaration} from '../src/agents/research/pcb-differential.ts'
import {pairTrace,planStackPair,verifyStackPair} from '../src/agents/research/pcb-pair-route.ts'
import type {Path} from '../src/agents/research/pcb-pour-geometry.ts'
import type {Trace} from '../src/agents/research/pcb-route-check.ts'
import type {StackPairInput,StackPairRule} from '../src/agents/research/pcb-stack-pair.ts'
import {checkStackReading,emptySeedPage,stackGuard,verifyStackSeed,type StackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import type {PhysicalReading} from '../src/agents/research/pcb-stack-source.ts'
import {projectWindow,receipts} from '../src/agents/research/project-window.ts'
import type {LayerEvidence} from '../src/lceda/pcb-layers.ts'
import {loadStackCopy} from './pcb-stack-receipts.ts'

type Options={layer:1|2,bend:boolean}
const pair={name:'PAIR',positiveNet:'PAIR_P',negativeNet:'PAIR_N'}
const exclusions=['Component','Via','Pour','Poured','Region','Arc','Attribute','Image','String','Dimension','Object']
const zero=Object.fromEntries(exclusions.map(k=>[k,0]))
const outline:Path=[0,0,'L',800,0,800,-600,0,-600,0,0]
const rect:Path=[50,-50,'L',750,-50,750,-550,50,-550,50,-50]

function coupon(seed:StackSeed,{layer,bend}:Options){
  const approved=verifyStackSeed(seed);assert(approved.ok)
  assert([1,2].includes(layer)&&typeof bend==='boolean')
  const {plan}=approved.value,{rules,limits,copper}=plan,{ground}=seed.input
  const referenceId=copper.find(x=>x.layerId===layer)?.referenceId,layerCount=copper.length
  assert(referenceId&&['sggs','sgppgs','sgpggpgs'].includes(copper.map(c=>c.role[0]).join(''))&&
    new Set(copper.filter(c=>c.role==='power').map(c=>c.net)).size<=1)
  const widthMil=Math.max(8,rules.signalMil),hole=Math.max(16,rules.viaHoleMil),rise=bend?120:0
  const ringSize=Math.max(32,rules.viaDiameterMil,hole+2*Math.ceil(limits.pthRingMm/0.0254))
  assert(widthMil<=16&&rules.clearanceMil<=Math.min(14,30-widthMil-0.05)&&rules.edgeMil<=44&&ringSize<=80&&
    !copper.some(c=>c.net===pair.positiveNet||c.net===pair.negativeNet))
  const ports=[{x:160,y:-210,net:pair.positiveNet},{x:160,y:-240,net:pair.negativeNet},
    {x:640,y:-210-rise,net:pair.positiveNet},{x:640,y:-240-rise,net:pair.negativeNet},
    {x:120,y:-420,net:ground}].map((p,i)=>i===4?{...p,number:'5',layer:12 as const,side:layer,
      pad:['ELLIPSE',ringSize,ringSize],hole:['ROUND',hole],metal:true}:{...p,number:String(i+1),layer,side:layer,
      pad:['RECT',16,16,0],hole:null,metal:false})
  // A 30 mil pitch gives about 24.85 mil total unmatched length at the two 45° turns.
  const rule:StackPairRule={pcbUuid:seed.target.pcbUuid,name:pair.name,positive:{net:pair.positiveNet,from:'T1.1',to:'T3.3'},
    negative:{net:pair.negativeNet,from:'T2.2',to:'T4.4'},widthMil,gapMil:30-widthMil,gapToleranceMil:0.05,
    maxSkewMil:0.1,maxUncoupledMil:bend?25:0.1,maxLengthMil:bend?530:480,layer,referenceNet:ground,anchor:'T5.5',impedance:null}
  return {layerCount,referenceId,ports,rule,bend,gridMil:0.1,outline,rect}
}

type Coupon=ReturnType<typeof coupon>
type Snapshot={physical:PhysicalReading,evidence:LayerEvidence,unexpected:Record<string,number>,pairs:unknown,
  pads:{id:string,number:string,net:string,x:number,y:number,layer:1|2|12,rotation:number,pad:unknown,hole:unknown,parent?:string,
    metal:unknown,offsetX:unknown,offsetY:unknown,angle:unknown,padType:unknown,special?:unknown}[],
  lines:(Trace & {id:string})[],fills:{id:string,net:string,layer:number,mode:number,lineWidth:number,path:Path|Path[]}[],
  outlines:{id:string,net:null,layer:number,width:number,path:Path}[]}
type Report={s:Snapshot,drc:boolean,stable:boolean,detail:{state:string,failedItems:number,totalCount:number,violations:unknown[]},
  rats:{items:unknown[],hasMore:boolean,nextCursor?:string,total?:number}}

const snapshotCode=(seed:StackSeed,linked:string)=>`
  const guard=async()=>{await linked();return ${stackGuard(seed,true)};};
  const field=(o,k)=>typeof o['getState_'+k]==='function'?o['getState_'+k]():o[k[0].toLowerCase()+k.slice(1)];
  const head=p=>({id:field(p,'PrimitiveId'),net:field(p,'Net'),layer:field(p,'Layer')});
  const all=async k=>{const list=await eda['pcb_Primitive'+k].getAll();if(!Array.isArray(list))throw Error('inventory');return list;};
  const snapshot=async()=>{
    const before=await guard(),unexpected={},byId=(a,b)=>a.id.localeCompare(b.id);
    for(const k of ${JSON.stringify(exclusions)})unexpected[k]=(await all(k)).length;
    const pads=(await all('Pad')).map(p=>({...head(p),x:field(p,'X'),y:field(p,'Y'),rotation:field(p,'Rotation'),
      number:field(p,'PadNumber'),pad:field(p,'Pad'),hole:field(p,'Hole'),parent:field(p,'ParentComponentPrimitiveId'),
      metal:field(p,'Metallization'),offsetX:field(p,'HoleOffsetX'),offsetY:field(p,'HoleOffsetY'),angle:field(p,'HoleRotation'),
      padType:field(p,'PadType'),special:field(p,'SpecialPad')})).sort(byId);
    const lines=(await all('Line')).map(p=>({...head(p),x1:field(p,'StartX'),y1:field(p,'StartY'),
      x2:field(p,'EndX'),y2:field(p,'EndY'),width:field(p,'LineWidth')})).sort(byId);
    const fills=(await all('Fill')).map(p=>{const q=field(p,'ComplexPolygon');
      return {...head(p),mode:field(p,'FillMode'),lineWidth:field(p,'LineWidth'),path:q.getSourceStrictComplex?.()??q.getSource()};}).sort(byId);
    const outlines=(await all('Polyline')).map(p=>({...head(p),width:field(p,'LineWidth'),path:field(p,'Polygon').getSource()})).sort(byId);
    const pairs=await eda.pcb_Drc.getAllDifferentialPairs(),after=await guard();
    if(JSON.stringify(before)!==JSON.stringify(after))throw Error('unstable stack');
    return {pads,lines,fills,outlines,pairs,unexpected,...after};
  };${linked}`

const geometry=(s:Snapshot)=>({pads:s.pads,lines:s.lines,fills:s.fills,outlines:s.outlines,pairs:s.pairs,unexpected:s.unexpected})
const normalize=(s:Snapshot)=>({...geometry(s),lines:s.lines.map(pairTrace)})
const unchanged=(s:Snapshot)=>`const current=await snapshot(),{physical,evidence,...copper}=current;
  if(JSON.stringify(copper)!==${JSON.stringify(JSON.stringify(geometry(s)))})throw Error('changed');await guard();`
const readReport=`const s=await snapshot();const drc=await eda.pcb_Drc.check(true,false,false);await guard();
  const detail=await eda.pcb_Drc.checkDetailed();await guard();const rats=await eda.pcb_Document.getRatlines();await guard();
  return {s,drc,detail,rats,stable:JSON.stringify(s)===JSON.stringify(await snapshot())};`

function input(seed:StackSeed,sessionId:string,s:Snapshot,c:Coupon):StackPairInput{
  const reading=checkStackReading(seed,sessionId,s.physical),{projectId,pcbUuid,schematicUuid}=seed.target
  assert.deepEqual(s.unexpected,zero)
  assert(checkPairDeclaration(s.pairs,pair).ok&&s.pads.length===5&&s.outlines.length===1&&s.fills.length===1)
  const ids=[...s.pads,...s.outlines,...s.fills,...s.lines].map(o=>o.id)
  assert(ids.every(id=>typeof id==='string'&&id.trim())&&new Set(ids).size===ids.length)
  assert.deepEqual(s.outlines[0],{id:s.outlines[0].id,net:null,layer:11,width:10,path:outline})
  const [{id,layer,mode,net,lineWidth,path:raw}]=s.fills,path=(Array.isArray(raw[0])?raw:[raw]) as Path[]
  // The v4.1 solid fill exposes 0.2 mil. Only the undilated region is credited.
  assert.deepEqual([layer,mode,net,lineWidth,path],[c.referenceId,0,c.rule.referenceNet,0.2,[rect]])
  const parts:StackPairInput['snapshot']['parts']=c.ports.map(({number,x,y,net,side,layer,pad,hole,metal})=>{
    const p=s.pads.find(row=>row.number===number)
    assert(p&&p.parent==null&&(p.special==null||Array.isArray(p.special)&&p.special.length===0))
    assert.deepEqual([p.x,p.y,p.net,p.layer,p.rotation,p.pad,p.hole,p.metal,p.offsetX,p.offsetY,p.angle,p.padType],
      [x,y,net,layer,0,pad,hole,metal,0,0,0,0])
    const size=Number(pad[1]),r=size/2
    return {id:'terminal:'+p.id,ref:'T'+number,footprintUuid:'standalone:'+p.id,layer:side,x,y,rotation:0,
      bbox:{minX:x-r,minY:y-r,maxX:x+r,maxY:y+r},pads:[{id:p.id,x,y,net,layer,number,rotation:0,
        shape:metal?'ELLIPSE':'RECT',w:size,h:size,plated:metal,hole:metal?Number(hole?.[1]):null}]}
  })
  return {seed,reading,pairs:s.pairs,gridMil:c.gridMil,index:new Map([['coupon-dimensions','derived']]),
    snapshot:{projectId,pcbUuid,schematicUuid,unit:'mil',layers:s.evidence,parts},
    rule:{fact:{source:'rule',value:c.rule},evidenceIds:['coupon-dimensions']},plane:{pcbUuid,layer,net,fill:{id,fill:true,lineWidth,path}}}
}

const key=({net,layer,width,x1,y1,x2,y2}:Trace)=>JSON.stringify([net,layer,width,...[[x1,y1],[x2,y2]].sort()])
function confirm(seed:StackSeed,id:string,c:Coupon,expected:Snapshot,{s,drc,detail,rats,stable}:Report){
  assert(stable===true&&drc===true&&detail.state==='passed'&&detail.failedItems===0&&detail.totalCount===0)
  assert.deepEqual(detail.violations,[]);assert.deepEqual(rats.items,[])
  assert(rats.hasMore===false&&rats.nextCursor===undefined&&(rats.total===0||rats.total===undefined))
  assert.deepEqual(normalize(s),normalize(expected))
  const checked=verifyStackPair(input(seed,id,s,c),{lines:s.lines,vias:[]});assert(checked.ok)
  return checked.value
}

function terminals(c:Coupon){return `
  const shape=await eda.pcb_MathPolygon.createPolygon(${JSON.stringify(outline)});await guard();
  if(!await eda.pcb_PrimitivePolyline.create('',11,shape,10,false))throw Error('outline');
  for(const {number,x,y,layer,pad,hole,net,metal} of ${JSON.stringify(c.ports)}){await guard();
    if(!await eda.pcb_PrimitivePad.create(layer,number,x,y,0,pad,net,hole,0,0,0,metal,0))throw Error('pad');}
  const plane=await eda.pcb_MathPolygon.createComplexPolygon(${JSON.stringify(rect)});await guard();
  if(!await eda.pcb_PrimitiveFill.create(${c.referenceId},plane,${JSON.stringify(c.rule.referenceNet)},0,4,false))throw Error('fill');
  await guard();const registered=await eda.pcb_Drc.createDifferentialPair(${JSON.stringify(pair.name)},
    ${JSON.stringify(pair.positiveNet)},${JSON.stringify(pair.negativeNet)});
  if(registered!==true)throw Error('declaration');return await snapshot();`}

/** The supplied seed must be an unused, independently verified blank copy. No write is retried. */
export async function runStackPairProbe(originalSeed:StackSeed,output:string,options:Options,offline?:LibrarySession,
  settle:()=>Promise<void>=()=>delay(1200)){
  const seed=structuredClone(originalSeed),requested=coupon(seed,options),dir=drawDirectory(output);assert(dir.ok)
  const io=offline??cliSession({timeoutMs:120000})
  mkdirSync(dir.value,{mode:0o700})
  const record=receipts(dir.value),seen=new Set([seed.saved.sessionId,seed.reopened.sessionId])
  const {target}=seed,{projectId,pcbUuid,pageUuid}=target
  const linked=`const linked=async()=>{const b=await eda.dmt_Board.getAllBoardsInfo(),s=b?.[0]?.schematic;
    if(b?.length!==1||b[0].pcb?.uuid!==${JSON.stringify(pcbUuid)}||s?.uuid!==${JSON.stringify(target.schematicUuid)}||
       s.page?.length!==1||s.page[0].uuid!==${JSON.stringify(pageUuid)})throw Error('board');
  };`
  const observe=snapshotCode(seed,linked)
  async function active(){
    const rows=await io.list();assert(Array.isArray(rows)&&rows.every(r=>typeof r?.sessionId==='string'&&r.sessionId.trim()&&typeof r.status==='string'))
    const open=rows.filter(r=>r.status==='alive').map(r=>r.sessionId).sort();assert(new Set(open).size===open.length)
    return open
  }
  record('requested',{target,profile:seed.input.profile,...requested})
  let stage='start',cleanupPending=false,frozen:Snapshot|undefined
  try{
    const before=await active()
    async function take(label:'saved'|'reopened'){
      stage='open-'+label
      let used=''
      const metrics=await projectWindow(io,seen,value=>{cleanupPending=value},async({sessionId,read,watch,reopen})=>{
        used=sessionId;assert.deepEqual(await active(),[...before,used].sort())
        watch(()=>`const p=await eda.dmt_Project.getCurrentProjectInfo();return p==null?
          await eda.dmt_Project.getReadyState()==='notLoaded':(p.uuid||p.projectUuid)===${JSON.stringify(projectId)};`)
        const scope=await reopen(projectId)
        for(const doc of [pageUuid,pcbUuid]){
          stage=label+(doc===pageUuid?'/activate-sheet':'/activate-pcb')
          assert(await read(`${linked}const current=async()=>{${scope}};
            if(!await current())return false;await linked();
            const doc=${JSON.stringify(doc)};await eda.dmt_EditorControl.openDocument(doc);
            if(await eda.dmt_EditorControl.waitForDocumentReady(doc,20000)!==true||!await current())return false;
            await linked();return true;`)===true)
          if(doc===pageUuid)assert(await read(emptySeedPage(seed))===true)
        }
        record('opened-'+label,{...target,sessionId})
        async function invoke<T>(name:string,code:string){
          stage=name;const data=await read(observe+code) as T
          record(name,{sessionId,data});return data
        }
        if(label==='saved'){
          const blank=await invoke<Snapshot>('blank','return await snapshot();')
          checkStackReading(seed,used,blank.physical);assert.deepEqual(blank.unexpected,zero)
          for(const rows of [blank.pads,blank.lines,blank.fills,blank.outlines,blank.pairs])assert.deepEqual(rows,[])
          record('intent-ports',{...target,sessionId})
          const ports=await invoke<Snapshot>('ports',unchanged(blank)+terminals(requested));assert.deepEqual(ports.lines,[])
          const plan=planStackPair(input(seed,used,ports,requested));record('planned',plan);assert(plan.ok)
          record('intent-route',{...target,sessionId,traces:plan.value.lines.length})
          const after=await invoke<Snapshot>('routed',`${unchanged(ports)}const expected=JSON.stringify({...copper,lines:[]});
            let last=current,written=0;
            for(const {net,layer,x1,y1,x2,y2,width} of ${JSON.stringify(plan.value.lines)}){
              if(JSON.stringify(await snapshot())!==JSON.stringify(last))throw Error('write changed');
              await guard();if(!await eda.pcb_PrimitiveLine.create(net,layer,x1,y1,x2,y2,width))throw Error('line');
              const observed=await snapshot(),{physical,evidence,...rest}=observed;
              const prev=new Map(last.lines.map(l=>[l.id,JSON.stringify(l)]));
              if(JSON.stringify({...rest,lines:[]})!==expected||rest.lines.length!==++written||
                new Set(rest.lines.map(l=>l.id)).size!==written||prev.size!==written-1||
                prev.size!==rest.lines.filter(l=>prev.get(l.id)===JSON.stringify(l)).length)throw Error('changed');
              last=observed;
            }return last;`)
          assert.deepEqual({...normalize(after),lines:[]},normalize(ports))
          assert.deepEqual(after.lines.map(pairTrace).map(key).sort(),plan.value.lines.map(key).sort())
          const first=await invoke<Report>('pre-save',readReport)
          confirm(seed,used,requested,after,first)
          record('intent-save',{...target,sessionId})
          assert(await invoke('save',`${unchanged(first.s)}const ok=await eda.pcb_Document.save();await guard();return ok===true;`)===true)
          frozen=first.s;await settle()
        }
        assert(frozen)
        return confirm(seed,used,requested,frozen,await invoke<Report>('read-'+label,readReport))
      })
      assert.deepEqual(await active(),before)
      record('closed-'+label,{...target,sessionId:used,metrics})
      return metrics
    }
    const saved=await take('saved'),reopened=await take('reopened');assert.deepEqual(saved,reopened)
    const result={scope:options.bend?'outer-layer 45-degree differential coupon':'outer-layer straight differential coupon',
      layerCount:requested.layerCount,layer:requested.rule.layer,...reopened,referenceContinuity:'GEOMETRY_VERIFIED',
      drc:true,ratlines:0,reopened:true,closed:true,deliverable:false} as const
    record('summary',result);return result
  }catch{
    record('stopped',{stage,cleanupPending})
    throw Error('多层差分试片核对未通过')
  }
}

async function main([run,probe,archive,request,factory,copy,output,...flags]:string[]){
  assert(run==='--run'&&[probe,archive,request,factory,copy,output].every(Boolean)&&
    flags.every(f=>['--bend','--bottom'].includes(f))&&new Set(flags).size===flags.length)
  const seed=loadStackCopy(probe,archive,request,factory,copy)
  console.log(JSON.stringify(await runStackPairProbe(seed,output,{bend:flags.includes('--bend'),layer:flags.includes('--bottom')?2:1})))
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  await main(process.argv.slice(2)).catch(()=>{
    console.error('多层差分试片未通过。请核对 --run <叠层探针回执> <原始导出> <板厂请求> <板厂资料> <空板副本回执> <仓外新目录> [--bend] [--bottom]、本地回执和窗口状态。')
    process.exitCode=1
  })
}
