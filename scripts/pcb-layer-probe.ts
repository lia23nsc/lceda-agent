/** 独立工艺试片，仅验证 SDK 和制造数据读回。没有器件与原理图，不可作为工程交付。 */
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {invoke,listSessions,locateCli,runCli} from '../src/lceda/cli.ts';
import {analyzeLayers,READ_LAYERS_JS} from '../src/lceda/pcb-layers.ts';
import {ensureProject} from '../src/lceda/workflow.ts';
import {listZipEntries,readZipEntry} from '../src/lceda/zip-image.ts';
import {freshBoardProbe,openFreshSession} from '../src/tools/eda.ts';

type Layers=Parameters<typeof analyzeLayers>[0];
type Copper={net:string;layer:number};
type Snapshot=Layers & {
  lines:(Copper & {x:number;y:number;endX:number;endY:number;width:number})[];
  vias:{net:string;x:number;y:number;diameter:number;hole:number;type:number;blind:string|null}[];
  pours:Copper[]|null;poured:{layer:number;net?:string;fills:number}[]|null;
  outline:number;drc:boolean|null;ratlines:number|null;
};

// Route length identifies its layer even if every copper file contains the same via flash.
const endX=(index:number)=>400+40*index;
// On v4.1 the enabled signal layers can change while getStackup still describes two layers.
function enabledSignals(raw:Layers,count:number){
  const active=analyzeLayers({count:raw.count,layers:raw.layers});
  const ids=[1,...Array.from({length:count-2},(_,i)=>15+i),2];
  assert(active.layerCount===count&&active.activeCopper?.length===count&&ids.every(id=>active.activeCopper?.includes(id))&&
    Array.isArray(raw.layers)&&raw.layers.every(l=>!ids.includes(l.id)||l.type==='SIGNAL'),'试片启用层不可确认');
  return ids;
}
export function trialLayers(raw:Layers,count:number){
  const ids=enabledSignals(raw,count);
  assert.deepEqual(analyzeLayers(raw).copperOrder,ids,'物理叠层与试片不符');
  return ids;
}
export function checkCoupon(ids:number[],saved:Snapshot,reopened:Snapshot){
  const both=[saved,reopened];
  const stackup=both.every(s=>{
    const a=analyzeLayers(s);
    return !a.issue&&a.layerCount===ids.length&&!!a.activeCopper&&isDeepStrictEqual(a.copperOrder,ids)&&
      Array.isArray(s.layers)&&s.layers.every(l=>!ids.includes(l.id)||l.type==='SIGNAL');
  })&&isDeepStrictEqual(saved.stackup,reopened.stackup);
  const traces=both.every(s=>s.lines.length===ids.length&&ids.every((id,i)=>s.lines.some(l=>
    l.layer===id&&l.net==='PROBE'&&l.width===10&&l.y===-200&&l.endY===-200&&
    ((l.x===200&&l.endX===endX(i))||(l.endX===200&&l.x===endX(i))))));
  const throughVia=both.every(s=>s.vias.length===1&&s.vias.every(v=>v.type===0&&(v.blind===null||v.blind==='')&&v.net==='PROBE'&&
    v.x===200&&v.y===-200&&v.hole===15&&v.diameter===30));
  const inner=(p:Copper)=>p.net==='PROBE'&&p.layer===ids[1];
  const filledInnerCopper=both.every(s=>s.pours?.length===1&&s.pours.every(inner)&&s.poured?.length===1&&
    s.poured.every(p=>p.layer===ids[1]&&(p.net==='PROBE'||p.net===undefined)&&p.fills>0))&&reopened.poured?.[0]?.net==='PROBE';
  const checks=both.every(s=>s.drc===true&&s.ratlines===0&&s.outline===1);
  return {stackup,traces,throughVia,filledInnerCopper,checks,blindBuriedVia:'untested',negativePlane:'untested',
    verified:stackup&&traces&&throughVia&&filledInnerCopper&&checks};
}

/** Limited to the EasyEDA mm format and geometry of this coupon. Unknown encodings remain unverified. */
export function checkGerber(files:[string,string][],count:number){
  const one=(pattern:RegExp)=>{
    const found=files.filter(([name])=>pattern.test(name));
    return found.length===1?found[0]![1].replaceAll('\r','').trim():'';
  };
  const gerber=(pattern:RegExp)=>{
    const text=one(pattern).split('\n').filter(l=>l&&!l.startsWith('G04')).join('\n');
    return text.startsWith('%FSLAX45Y45*%\n%MOMM*%\n')&&text.endsWith('\nM02*')&&!/%(?:LPC|IPNEG)/.test(text)?text:'';
  };
  const circular=(text:string,mm:number,commands:string)=>{
    for(const [,code,width] of text.matchAll(/^%ADD(\d+)C,(\d+\.\d+)\*%$/gm)){
      if(Number(width)===mm&&text.includes(`\nG54D${code}*\n${commands}\n`))return true;
    }
    return false;
  };
  const copper=Array.from({length:count},(_,i)=>gerber(i===0?/\.gtl$/i:i===count-1?/\.gbl$/i:new RegExp(`\\.g(?:in|i)?${i}$`,'i')));
  const traces=copper.map((text,i)=>{
    const a='G01X508000Y-508000',b=`G01X${endX(i)*2540}Y-508000`;
    return circular(text,0.254,`${a}D02*\n${b}D01*`)||circular(text,0.254,`${b}D02*\n${a}D01*`);
  });
  const annularPads=copper.map(text=>circular(text,0.762,'G01X508000Y-508000D03*'));
  const outline=gerber(/\.gko$/i).includes('\nG01X0Y0D02*\nG01X2032000Y0D01*\nG01X2032000Y-1524000D01*\nG01X0Y-1524000D01*\nG01X0Y0D01*\n');
  const drill=one(/Drill_PTH_Through\.drl$/i);
  const through=/^;TYPE=PLATED$/m.test(drill)&&/^METRIC,LZ,0000\.00000$/m.test(drill)&&/^T01C0\.3810*$/m.test(drill)&&
    /\nT01\nX5\.080*Y-5\.080*\nM30$/.test(drill);
  // v4.1 exports the pour inset by 4 mil with an 8 mil circular stroke on the same contour.
  const inner=copper[1]??'';
  const inset='G01X264160Y-751840D02*\nG01X264160Y-264160D01*\nG01X751840Y-264160D01*\nG01X751840Y-751840D01*\nG01X264160Y-751840D01*';
  const region=inner.includes('\nG36*\nG01X254000Y-254000D02*\nG01X762000Y-254000D01*\nG01X762000Y-762000D01*\nG01X254000Y-762000D01*\nG01X254000Y-254000D01*\nG37*\n')||
    (inner.includes(`\nG36*\n${inset}\nG37*\n`)&&circular(inner,0.2032,inset));
  const copperCount=files.filter(([name])=>/\.g(tl|bl|(?:in|i)?\d+)$/i.test(name)).length;
  return {traces,annularPads,outline,through,region,verified:copperCount===count&&traces.every(Boolean)&&annularPads.every(Boolean)&&outline&&through&&region};
}

export function projectGuard(project:string,pcb:string){
  return `const guard=async()=>{
    const p=await eda.dmt_Project.getCurrentProjectInfo();
    if ((p?.uuid||p?.projectUuid)!==${JSON.stringify(project)}) throw Error('PROJECT_CHANGED');
    const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if(doc?.uuid!==${JSON.stringify(pcb)}||(doc.parentProjectUuid&&doc.parentProjectUuid!==${JSON.stringify(project)})) throw Error('PCB_CHANGED');
  };`;
}

const inspect=`
  const read=async fn=>{try{return await fn()}catch{return null}};
  const layers=${READ_LAYERS_JS};
  const outline=(await eda.pcb_PrimitivePolyline.getAll()).filter(p=>p.layer===11).length;
  const lines=(await eda.pcb_PrimitiveLine.getAll()).map(p=>({net:p.net,layer:p.layer,x:p.startX,y:p.startY,endX:p.endX,endY:p.endY,width:p.lineWidth}));
  const vias=(await eda.pcb_PrimitiveVia.getAll()).map(p=>({net:p.net,x:p.x,y:p.y,diameter:p.diameter,hole:p.holeDiameter,
    type:p.getState_ViaType?.()??p.viaType,blind:p.getState_DesignRuleBlindViaName?.()??p.designRuleBlindViaName??null}));
  const pours=await read(async()=>(await eda.pcb_PrimitivePour.getAll()).map(p=>({layer:p.layer,net:p.net})));
  const poured=await read(async()=>{
    const areas=await eda.pcb_PrimitivePour.getAll();
    return (await eda.pcb_PrimitivePoured.getAll()).map(p=>{
      const parent=p.getState_PourPrimitiveId?.()??p.pourPrimitiveId;
      const owner=parent&&areas.find(a=>a.primitiveId===parent&&a.layer===p.layer);
      return {layer:p.layer,net:p.getState_Net?.()||p.net||owner?.net,parent,
        fills:(p.getState_PourFills?.()??p.pourFills).filter(f=>f.fill===true&&f.path).length};
    });
  });
  const drc=await read(()=>eda.pcb_Drc.check(true,false,false));
  const rats=await read(()=>eda.pcb_Document.getRatlines());
  await guard();
  return {...layers,outline,lines,vias,pours,poured,drc,ratlines:Array.isArray(rats?.items)?rats.items.length:null};`;

const emptyProbe=`
  const owner=await eda.dmt_Project.getCurrentProjectInfo();
  if(![owner.name,owner.friendlyName].some(n=>/^layer-probe-[0-9a-f-]{12}( ?-[2-6])?$/i.test(n)))throw Error('NOT_PROBE');
  for(const api of [eda.pcb_PrimitiveComponent,eda.pcb_PrimitiveLine,eda.pcb_PrimitivePolyline,eda.pcb_PrimitiveVia,eda.pcb_PrimitivePour])
    if((await api.getAll()).length)throw Error('NOT_EMPTY');`;

function draw(ids:number[]){
  return `
    ${emptyProbe}
    const actual=${READ_LAYERS_JS};
    const order=(${analyzeLayers.toString()})(actual).copperOrder;
    if(order?.join(',')!=='${ids.join(',')}'||!actual.layers?.every(l=>!order.includes(l.id)||l.type==='SIGNAL'))throw Error('STACK_CHANGED');
    const bounds=await eda.pcb_MathPolygon.createPolygon([0,0,'L',800,0,800,-600,0,-600,0,0]);
    await guard();
    if(!await eda.pcb_PrimitivePolyline.create('',11,bounds,10,false)) throw Error('OUTLINE');
    await guard();
    const via=!!await eda.pcb_PrimitiveVia.create('PROBE',200,-200,15,30,0);
    const lines=[];
    for(const [id,x] of ${JSON.stringify(ids.map((id,i)=>[id,endX(i)]))}){
      await guard();
      lines.push(!!await eda.pcb_PrimitiveLine.create('PROBE',id,200,-200,x,-200,10));
    }
    const area=await eda.pcb_MathPolygon.createPolygon([100,-100,'L',300,-100,300,-300,100,-300,100,-100]);
    await guard();
    const pour=!!await eda.pcb_PrimitivePour.create('PROBE',${ids[1]},area,undefined,true,'PROBE',0);
    await guard();
    if(pour)await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
    await guard();
    const saved=await eda.pcb_Document.save();
    return {via,lines,pour,saved};`;
}

async function main(output:string,count:number,resume?:string,review=false){
  assert(output&&[4,6,8].includes(count),'node scripts/pcb-layer-probe.ts <仓库外新目录> [4|6|8]');
  const dir=resolve(output),rel=relative(realpathSync(fileURLToPath(new URL('..',import.meta.url))),realpathSync(dirname(dir)));
  assert(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep),'回执必须在仓库外');
  const cliPath=locateCli().path;
  assert(cliPath,'未找到嘉立创 CLI');
  mkdirSync(dir);
  const record=(name:string,data:unknown)=>writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'});
  let session='',project='',pcb='',stage='';
  let ids:number[]=[],saved:Snapshot,reopened:Snapshot,gerber:ReturnType<typeof checkGerber>|null=null;
  if(resume){
    const read=(name:string)=>JSON.parse(readFileSync(join(resume,name+'.json'),'utf8'));
    const old=read('target'),closed=read('closed-saved');
    assert(old.count===count&&old.session===closed.session&&old.project===closed.project&&old.project&&old.pcb,'原试片身份不一致');
    if(review){
      assert(read('closed-reopened').project===old.project&&read('draw').saved===true,'缺少已保存并重开的试片');
      saved=read('reopened');
      ids=trialLayers(saved,count);
      const prior=checkCoupon(ids,read('saved'),saved);
      assert(prior.traces&&prior.throughVia&&prior.checks,'已保存或重开的试片不完整');
      record('prior',{...prior,firstReopen:analyzeLayers(saved)});
    }else{
      assert(read('stopped').stage==='layers'&&!existsSync(join(resume,'draw.json')),'只能恢复层设置后中断的独立空试片');
      enabledSignals(read('layers'),count);
    }
    project=old.project;pcb=old.pcb;
  }
  const opts={cliPath,retries:0};
  const active='const p=await eda.dmt_Project.getCurrentProjectInfo();return p?.uuid||p?.projectUuid||"";';
  async function call<T>(label:string,code:string){
    stage=label;
    const response=await invoke<T>(session,code,opts);
    if(!response.ok){record('failure',{label,error:response.error});throw Error(`探针调用失败 ${label}`)}
    return response.value as T;
  }
  const guarded=<T>(label:string,code:string)=>call<T>(label,projectGuard(project,pcb)+'await guard();'+code);
  const reopen=async()=>assert(await call<boolean>('reopen',`const u=${JSON.stringify(project)};return await eda.dmt_Project.openProject(u)===true&&await eda.dmt_Project.waitForReady(u,20000)===true;`));
  const close=async(label:string)=>{
    const closing=session;
    session='';
    const owner=await invoke(closing,active,opts);
    assert(owner.ok&&owner.value===project,'工程身份变化，不能关闭');
    if(!project){
      const state=await invoke(closing,'return await eda.dmt_Project.getReadyState();',opts);
      assert(state.ok&&state.value==='notLoaded','未确认是新空白窗口');
    }
    const closed=await runCli<{status:string}>(['session','close','--session',closing,'--destroy','true'],opts);
    assert(closed.ok&&closed.value?.status==='closed','窗口关闭失败');
    const all=await listSessions(opts);
    assert(all.ok&&Array.isArray(all.value)&&!all.value.some((s:{sessionId:string;status:string})=>s.sessionId===closing&&s.status!=='closed'),'窗口仍在使用');
    record('closed-'+label,{project,session:closing});
  };
  async function openPcb(){
    assert.equal(await call<string>('project',active),project);
    const found=await call<{schematicUuid:string}>('board',freshBoardProbe);
    assert(found?.schematicUuid,'缺少唯一默认板');
    const uuid=await call<string>('pcb',`const b=await eda.dmt_Board.getAllBoardsInfo();
      return b.length===1&&b[0]?.schematic?.uuid===${JSON.stringify(found.schematicUuid)}?b[0].pcb?.uuid:'';`);
    assert(uuid&&(!pcb||pcb===uuid),'重开 PCB 身份不一致');
    pcb=uuid;
    assert(await call<boolean>('activate',`const u=${JSON.stringify(pcb)};await eda.dmt_EditorControl.openDocument(u);
      return await eda.dmt_EditorControl.waitForDocumentReady(u,20000)===true;`));
  }
  async function writeCoupon(){
    session=await openFreshSession(opts.cliPath);
    try{
      if(resume)await reopen();
      else{
        stage='create';
        const created=await ensureProject(session,'layer-probe-'+randomUUID().slice(0,12),{cliPath});
        assert(!created.reused&&created.projectId,'未能创建独立工程');
        project=created.projectId;
      }
      await openPcb();
      record('initial',{project,pcb,session,count});
      const layers=await guarded<Layers & {changed:boolean;saved:boolean}>('layers',`
        ${emptyProbe}
        const before=await eda.pcb_Layer.getTheNumberOfCopperLayers();
        if(before!==2&&before!==${count})throw Error('LAYER_COUNT_CHANGED');
        await guard();
        const changed=before===${count}||await eda.pcb_Layer.setTheNumberOfCopperLayers(${count});
        await guard();
        const saved=await eda.pcb_Document.save();
        await new Promise(resolve=>setTimeout(resolve,1500));
        await guard();
        let physicalConfiguration=null;
        try{physicalConfiguration=(await eda.pcb_Layer.getCurrentPhysicalStackingConfiguration())?.layerCount??null}catch{}
        return {changed,before,saved,physicalConfiguration,...(${READ_LAYERS_JS})};`);
      record('layers',layers);
      assert(layers.changed===true&&layers.saved===true,'试片层数修改或保存失败');
      enabledSignals(layers,count);
      let current:Layers=layers;
      if(!analyzeLayers(layers).copperOrder){
        await new Promise(resolve=>setTimeout(resolve,8000));
        await close('configured');
        session=await openFreshSession(opts.cliPath);
        await reopen();
        await openPcb();
        current=await guarded<Layers>('reloaded',`return ${READ_LAYERS_JS};`);
        record('reloaded',current);
      }
      record('target',{project,pcb,session,count});
      ids=trialLayers(current,count);
      const written=await guarded<{saved:boolean}>('draw',draw(ids));
      record('draw',written);
      assert(written.saved===true,'保存失败');
      saved=await guarded<Snapshot>('saved',inspect);
      record('saved',saved);
      await new Promise(resolve=>setTimeout(resolve,8000));
    }finally{if(session)await close('saved')}
  }
  try{
    if(!review)await writeCoupon();
    session=await openFreshSession(cliPath);
    try{
      await reopen();
      await openPcb();
      if(review)record('target',{project,pcb,session,count});
      reopened=await guarded<Snapshot>('reopened',inspect);
      record('reopened',reopened);
      const result=checkCoupon(ids,saved!,reopened);
      record('coupon',result);
      if(result.traces&&result.throughVia&&result.checks){
        trialLayers(reopened,count);
        // Inspect the SDK output in memory only. Do not create a deliverable archive.
        const bytes=await guarded<number[]>('gerber',`
          const f=await eda.pcb_ManufactureData.getGerberFile('diagnostic',false,'mm');
          if(!f||!f.size||f.size>1048576)throw Error('GERBER_SIZE');
          await guard();return Array.from(new Uint8Array(await f.arrayBuffer()));`);
        const zip=Buffer.from(bytes);
        const files=listZipEntries(zip).map((entry):[string,string]=>{
          assert(entry.uncompressedSize<=1048576);
          return [entry.name,readZipEntry(zip,entry)?.toString('utf8')??''];
        });
        record('diagnostic',{size:zip.length,sha256:createHash('sha256').update(zip).digest('hex'),files});
        gerber=checkGerber(files,count);
      }
    }finally{await close('reopened')}
  }catch(error){
    record('stopped',{stage,count});
    throw error;
  }
  const coupon=checkCoupon(ids,saved!,reopened);
  const summary={count,ids,coupon,gerber,review,deliverable:false,verified:coupon.verified&&gerber?.verified===true};
  record('summary',summary);
  console.log(JSON.stringify(summary));
  if(!summary.verified)process.exitCode=2;
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  assert(process.argv.length<=4||process.argv.length===6&&['--resume-layers','--inspect-only'].includes(process.argv[4]!)&&process.argv[5]);
  await main(process.argv[2]??'',Number(process.argv[3]??4),process.argv[5],process.argv[4]==='--inspect-only');
}
