import {Knowledge} from '../src/agents/research/knowledge.ts'
import {checkLibrary,checkPlacement} from '../src/agents/research/execution.ts'
import {Session} from '../src/agent/session.ts';
import {createRegistry} from '../src/tools/index.ts';
import {openFreshSession} from '../src/tools/eda.ts';
import {listSessions,locateCli,invoke,runCli} from '../src/lceda/cli.ts';
import {comparePinNets,readSchematicNetlist} from '../src/lceda/schematic-netlist.ts';
import {readSheet,verifySheet} from '../src/lceda/schematic-sheet.ts';
import {parsePlan} from '../src/agents/open-design.ts';
import {schematic} from '../src/agents/open-schematic.ts';
import {readdirSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {missingWires,repairWiring,verifiedPlacedPins,verifyParts,verifyRecoverySheet} from '../src/agents/open-repair.ts';
import {getPinGeometry,listComponents} from '../src/lceda/workflow.ts';
import {reviewedSuccessfully} from '../src/agent/workflow-state.ts';

const [file,output]=process.argv.slice(2);
assert(file&&output);
const {design,wiring,research}=JSON.parse(readFileSync(file,'utf8'));
assert(wiring&&!parsePlan(design).questions.length);
assert(process.argv.length===4||process.argv.length===5&&['--resume-placed','--resume-empty','--repair-empty','--resume-branches'].includes(process.argv[4]!));
assert(locateCli().path,'未找到嘉立创 CLI');
const dir=resolve(output);
const filterStudy=research?.rules==='rc-lowpass-v1'
if(filterStudy)assert(dir===join(dirname(resolve(file)),'eda'));
if(research?.device||research?.rules==='cross-v1'||filterStudy){
  assert(filterStudy?!research.device:research.rules==='cross-v1'&&research.device)
  const root=dirname(resolve(file))
  assert.equal(resolve(file),join(root,'generated.json'))
  const {execFileSync}=await import('node:child_process')
  execFileSync(process.execPath,[join(import.meta.dirname,filterStudy?'research-filter.ts':'research-cross.ts'),'--replay',root],{timeout:120000})
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{design,wiring,research})
}
const knowledge=research?new Knowledge():undefined
const repair=process.argv[4]==='--repair-empty';
const resume=process.argv[4]==='--resume-empty';
const partial=process.argv[4]==='--resume-branches';
const attempts=partial?readdirSync(dir).filter(f=>/^branches(-\d+)?-start\.json$/.test(f)).length:0;
const branch=attempts?'branches-'+attempts:'branches';
const placed=process.argv[4]==='--resume-placed';
const retained=new Map<string,Record<string,any>>();
const existing=repair||resume||partial||placed;
if(existing)assert(!readdirSync(dir).includes('pass.json'),'已验收的工程禁止重放');
if(!existing)mkdirSync(dir);
const session=existing?Session.open(dir):Session.create(dir),registry=createRegistry(),cli=locateCli().path!;
const sheetReceipts=existing?readdirSync(dir).filter(f=>/^(sheet-\d+|\d+-WIRE|(?:document-)?(?:saved|reopened)-sheet)\.json$/.test(f))
  .map(f=>JSON.parse(readFileSync(join(dir,f),'utf8'))):[];
const checkFrame=(frame:unknown)=>verifyRecoverySheet(frame,(session.state.design as any).eda.intent?.sheet,sheetReceipts);
let id='',uuid='',seq=0;
const record=(name:string,data:unknown)=>writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx'});
const identity='const p=await eda.dmt_Project.getCurrentProjectInfo();return p?.uuid||p?.projectUuid||"";';
async function guard(){
  const p=await invoke(id,identity);
  assert(uuid&&p.ok&&p.value===uuid,'工程身份不符');
}
async function call(stage:string,tool:string,input:Record<string,unknown>){
  if(id)await guard();
  // Keep the read-only frame receipt separate from the numbered research actions.
  if(stage==='SHEET'){
    assert(tool==='eda_inspect'&&input.sheet===true&&id&&uuid);
    const r=await registry.call(tool,input,session.context());
    if(existing&&r.ok)checkFrame((r.data as {frame:unknown}).frame);
    record('sheet-'+seq,{uuid,id,page,input,r});
    if(!r.ok)throw Error(r.error.message);
    return r.data as Record<string,any>;
  }
  if(tool==='eda_place'&&retained.has(String(input.designator))){
    const item=retained.get(String(input.designator))!;
    assert(item.lcsc===input.lcsc&&item.deviceName===input.selectedName);
    if(research)checkPlacement(design.parts.find((p:{ref:string})=>p.ref===input.designator),item,research.device);
    return item;
  }
  console.log(++seq,stage);
  if(research)record('intent-'+seq,{research,stage,input,seq,uuid,id,page:(session.state.design as any)?.eda?.pageUuid});
  const cached=tool==='eda_search'?knowledge?.lookup(String(input.keyword)):undefined
  const r=cached?{ok:true as const,data:{keyword:input.keyword,count:1,devices:[cached],source:'verified-cache'}}:
    await registry.call(tool,input,session.context());
  record(seq+'-'+stage,{input,r});
  session.save();
  if(!r.ok)throw Error(r.error.message);
  if(research&&stage==='FOOTPRINT')checkLibrary(design.parts,r.data as Record<string,any>,research.device);
  if(research&&stage==='PLACE')checkPlacement(design.parts.find((p:{ref:string})=>p.ref===input.designator),r.data as Record<string,any>,research.device);
  return r.data as Record<string,any>;
}
async function close(){
  await guard();
  const r=await runCli<{status:string}>(['session','close','--session',id,'--destroy','true'],{retries:0});
  assert(r.ok&&r.value?.status==='closed');
  const all=await listSessions();
  assert(all.ok&&Array.isArray(all.value)&&!all.value.some((s:{sessionId:string,status:string})=>s.sessionId===id&&s.status!=='closed'));
  record('closed-'+seq,{id,uuid});
  console.log('closed');
}
if(research){
  if(!existing)record('research',research);
  else assert.deepEqual(JSON.parse(readFileSync(join(dir,'research.json'),'utf8')),research);
}
if(!existing)record('input',{design,wiring});
else assert.deepEqual(JSON.parse(readFileSync(join(dir,'input.json'),'utf8')),{design,wiring});
const pre=await listSessions();
assert(pre.ok&&Array.isArray(pre.value));
const p=existing?JSON.parse(readFileSync(join(dir,'1-PROJECT.json'),'utf8')).r.data:await call('PROJECT','eda_project',{fresh:true});
if(existing){
  const e=(session.state.design as any).eda;
  assert(p.isolated&&!p.reused&&p.projectId&&e.projectId===p.projectId&&e.pageUuid);
  assert(!pre.value.some((s:{sessionId:string,status:string})=>s.sessionId===e.sessionId&&s.status!=='closed'));
  record(placed?'placed-start':partial?branch+'-start':resume?'resume-start':'document-start',{uuid:p.projectId});
  seq=placed?100:partial?300+attempts*10:resume?50:200;
  p.sessionId=await openFreshSession(cli);
}
assert(p.isolated&&!p.reused&&p.projectId&&p.sessionId&&!pre.value.some((s:{sessionId:string,status:string})=>s.sessionId===p.sessionId));
id=p.sessionId;uuid=p.projectId;
const page=(session.state.design as any).eda.pageUuid;
async function verify(label:string){
  await guard();
  const observed=await readSchematicNetlist(id,cli,page);
  record((repair?'document-':'')+label,observed);
  assert(observed);
  assert.deepEqual(comparePinNets(wiring.nets,observed),[]);
  assert.deepEqual(comparePinNets(observed,wiring.nets),[]);
  const plan=(session.state.design as any).eda.intent?.sheet;
  const snapshot=await verifySheet({sessionId:id,projectId:uuid,pageUuid:page,cliPath:cli},plan);
  record((repair?'document-':'')+label+'-sheet',{plan,snapshot});
}
try{
  if(existing){
    const e=(session.state.design as any).eda;
    const opened=await invoke(id,'const u='+JSON.stringify(uuid)+';return await eda.dmt_Project.openProject(u)&&await eda.dmt_Project.waitForReady(u,20000)',{retries:0});
    assert(opened.ok&&opened.value);
    await guard();
    const actual=await listComponents({sessionId:id,cliPath:cli,pageUuid:page});
    // The netlist export saves the active document. Check the original sheet first.
    checkFrame((await readSheet({sessionId:id,projectId:uuid,pageUuid:page,cliPath:cli},false)).frame);
    const observed=await readSchematicNetlist(id,cli,page);
    const count=await invoke(id,'return (await eda.sch_PrimitiveWire.getAll()).length');
    assert(count.ok);
    e.sessionId=id;
    if(!resume){
      if(placed)assert(!e.intent&&observed?.length===0&&count.value===0);
      verifyParts(Object.values(e.placed),actual);
      const receipts=readdirSync(dir).filter(f=>/^\d+-PLACE\.json$/.test(f));
      assert.equal(receipts.length,Object.keys(e.placed).length);
      for(const file of receipts){
        const r=JSON.parse(readFileSync(join(dir,file),'utf8')).r;
        const a=r.data;
        assert(r.ok&&e.placed[a.componentId]?.designator===a.designator);
        assert(design.parts.some((p:{ref:string})=>p.ref===a.designator));
        assert(Number.isFinite(a.placement?.x)&&Number.isFinite(a.placement?.y),'缺少器件放置坐标 '+a.designator);
        const live=await getPinGeometry({...e,cliPath:cli},a.componentId);
        retained.set(a.designator,{...a,pins:verifiedPlacedPins(a.pins,live)});
      }
      assert.equal(retained.size,receipts.length);
    }
    if(placed){
      record('placed-readback',[...retained.values()]);
    }else if(resume){
      assert(!e.intent&&!Object.keys(e.placed??{}).length&&!actual.some(c=>c.designator)&&observed?.length===0&&count.value===0);
    }else{
      if(partial){
        assert(!e.intent&&observed?.length&&count.value);
        const receipts=readdirSync(dir).filter(f=>/^\d+-WIRE\.json$/.test(f));
        assert.equal(receipts.length,attempts+1);
        receipts.sort((a,b)=>parseInt(b)-parseInt(a));
        if(attempts){
          const previous=attempts===1?'branches':'branches-'+(attempts-1);
          const last=JSON.parse(readFileSync(join(dir,previous+'-before.json'),'utf8'));
          assert(Number(count.value)>last.count,'没有新增支线，禁止重复执行');
        }
        const failed=JSON.parse(readFileSync(join(dir,receipts[0]!),'utf8'));
        assert(!failed.r.ok&&['EDA_WIRING_FAILED','WIRING_DRAW_FAILED'].includes(failed.r.error.code));
        assert.deepEqual(failed.input.nets,wiring.nets);
      }
      const input=partial?{nets:wiring.nets,powerSymbols:false,documentWire:true}:missingWires(wiring.nets,e.intent.nets,observed,Object.values(e.placed),actual,count.value);
      record(partial?branch+'-before':'document-before',{actual,observed,count:count.value,intent:e.intent??wiring});
      await repairWiring((stage,tool,args)=>{
        if(stage==='WIRE')e.intent=undefined;
        return call(stage,tool,args);
      },input,partial);
      assert(reviewedSuccessfully(await call('SCH_REVIEW','eda_review',{scope:'sch'}),'sch',actual.filter(c=>c.designator).length));
    }
  }
  if(!repair&&!partial)await schematic(design.title,design,{id:'structured',complete:async()=>{throw Error('需要明确选型')}},call,wiring);
  await verify('saved');
  await new Promise(resolve=>setTimeout(resolve,8000));
}finally{await close()}
id=await openFreshSession(cli);
seq++;
try{
  const r=await invoke(id,'const u='+JSON.stringify(uuid)+';return await eda.dmt_Project.openProject(u)===true && await eda.dmt_Project.waitForReady(u,20000)===true;',{retries:0,timeoutMs:45000});
  assert(r.ok&&r.value);
  await verify('reopened');
}finally{await close()}
record('pass',{uuid,parts:design.parts.length,nets:wiring.nets.length});
if(knowledge&&!existing&&dir===join(dirname(resolve(file)),'eda')&&['rc-lowpass-v1','cross-v1','can-middle-v1'].includes(research.rules)){
  console.log('verified patterns',knowledge.learn(dirname(resolve(file))))
}
console.log('PASS');
