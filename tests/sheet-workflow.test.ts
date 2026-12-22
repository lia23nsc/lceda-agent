import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import type {ToolContext} from '../src/agent/types.ts';

// Only replace the CLI boundary. Run the registry, planner and SDK probes together offline.
const target=new URL('../src/lceda/cli.ts',import.meta.url).href;
const hook=registerHooks({load(url,context,next){
  if(url!==target)return next(url,context);
  return {shortCircuit:true,format:'module',source:`
    export const offline={}, locateCli=()=>({path:'offline'});
    export class CliError extends Error {}
    export const runCli=()=>{throw Error('禁止启动客户端')},listSessions=runCli,openProject=runCli;
    export async function invoke(id,code){
      return {ok:true,value:await new Function('eda','return (async()=>{'+code+'})()')(offline.eda)};
    }`};
}});
const {offline}=await import('../src/lceda/cli.ts') as unknown as {offline:{eda:object}};
assert(offline);
const {createRegistry}=await import('../src/tools/index.ts');
const {sheetArea,verifySheet}=await import('../src/lceda/schematic-sheet.ts');
const {listWires,drawWire,placeComponent}=await import('../src/lceda/workflow.ts');
hook.deregister();

const frame={minX:0,minY:0,maxX:1170,maxY:830};
const area=sheetArea(frame);
const nets=[{name:'GND',pins:['J1.1','J2.1']},{name:'VCC',pins:['J1.2','J2.2']}];
const page={projectId:'project',pageUuid:'page',sessionId:'session'};
function fixture(){
  const parts=['J1','J2'].map(designator=>({primitiveId:designator,designator}));
  const box={minX:200,maxX:900,minY:200,maxY:700};
  const drawing={frame,box,omitLabel:0};
  const wires:{primitiveId:string;net:string;line:number[]}[]=[];
  const labels:{primitiveId:string;parentPrimitiveId:string;value:string;valueVisible:boolean}[]=[];
  const state={design:{eda:{...page,schematicName:'sch',pageName:'P1',placed:Object.fromEntries(
    parts.map(p=>[p.designator,{componentId:p.primitiveId,designator:p.designator}]))}}} as Record<string,any>;
  const ctx={session:{state}} as ToolContext;
  const registry=createRegistry();
  offline.eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:page.projectId})},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:page.pageUuid})},
    dmt_EditorControl:{openDocument:()=>true,waitForDocumentReady:()=>true},
    sch_Document:{waitForAllDocsConsistent:()=>({ok:true}),save:()=>true},
    sch_PrimitiveComponent:{getAll:async(kind:string)=>kind==='sheet'?[{primitiveId:'frame'}]:parts},
    sch_Primitive:{getPrimitivesBBox:(ids:string[])=>ids[0]==='frame'?drawing.frame:drawing.box},
    sch_SourcePin:{getGeometry:({primitiveId:id}:{primitiveId:string})=>({value:['GND','VCC'].map((pinName,i)=>({
      pinNumber:String(i+1),pinName,x:id==='J1'?300:800,y:400+i*100,side:'left'}))})},
    sch_PrimitiveWire:{getAll:async()=>wires,create:(line:number[],net:string)=>{
      const wire={primitiveId:'w'+(wires.length+1),net,line};wires.push(wire);return wire;
    }},
    sch_PrimitiveAttribute:{getAll:async()=>labels},
    sch_SourcePrimitiveAttribute:{addNetLabel:({net}:{net:string})=>{
      const primitiveId='label'+wires.length;
      if(drawing.omitLabel!==wires.length)labels.push({primitiveId,parentPrimitiveId:wires.at(-1)!.primitiveId,value:net,valueVisible:true});
      return {value:{primitiveId}};
    }},
    sch_ManufactureData:{getNetlistFile:()=>({text:()=> 'PROTEL NETLIST 2.0\n'+nets.map(n=>{
      const members=wires.filter(w=>w.net===n.name).map(w=>(w.line.at(-2)===300?'J1':'J2')+'-'+(w.line.at(-1)===400?'1':'2'));
      return '(\n'+n.name+'\n'+members.join('\n')+'\n)\n';
    }).join('')})},
  };
  const wire=(selected=nets,resumeBranches=false)=>registry.call('eda_wiring',{
    nets:selected,sheet:area,documentWire:true,powerSymbols:false,resumeBranches},ctx);
  return {drawing,wires,labels,state,wire};
}

test('同一工程换页后拒绝放置、首次画线和反向重试',async()=>{
  const {wires}=fixture();
  const ctx={...page,schematicName:'sch',pageName:'P1'};
  const eda=offline.eda as Record<string,any>;
  let active='other',writes=0;
  eda.dmt_SelectControl.getCurrentDocumentInfo=()=>({uuid:active});
  eda.sch_PrimitiveComponent.create=()=>{writes++;return 'wrong'};
  await assert.rejects(placeComponent(ctx,{libraryUuid:'lib',uuid:'dev'},10,20),/图页/);
  const draw=()=>drawWire(ctx,[[100,100],[100,120]],'VCC',true);
  await assert.rejects(draw(),/图页/);
  assert.equal(writes,0);assert.equal(wires.length,0);
  active=page.pageUuid;
  eda.sch_PrimitiveWire.create=()=>{writes++;active='other';throw Error('create failed')};
  await assert.rejects(draw(),/图页/);
  assert.equal(writes,1);
});

test('画完第一条线后换页，停止添加网标且不写入下一条线',async()=>{
  const {wire,wires,labels,state}=fixture();
  const eda=offline.eda as Record<string,any>;
  eda.dmt_SelectControl.getCurrentDocumentInfo=()=>({uuid:wires.length?'other':page.pageUuid});
  assert(!(await wire()).ok);
  assert.equal(labels.length,0);assert.equal(wires.length,1);
  assert.equal(state.design.eda.intent,undefined);
});

test('同名两支线缺一个网标时即使官方网表正确也不保存意图',async()=>{
  const {drawing,wires,state,wire}=fixture();
  drawing.omitLabel=2;
  const result=await wire();
  assert.equal(wires.length,4);
  assert(!result.ok);assert.match(result.error.message,/网标 GND/);
  assert.equal(state.design.eda.intent,undefined);
  const retry=await wire();
  assert(!retry.ok);assert.match(retry.error.message,/已有导线/);
  assert.equal(wires.length,4);
  const resume=await wire(nets,true);
  assert(!resume.ok);assert.match(resume.error.message,/网标 GND/);
  assert.equal(wires.length,4);
  assert.equal(state.design.eda.intent,undefined);
});

test('真实编辑器把同一折线返回为两组端点，恢复仅拼接共用拐点的正交线段',async()=>{
  const {wires}=fixture();
  const pin=[495,555],corner=[475,555],label=[475,575];
  for(const a of [[pin,corner],[corner,pin]])for(const b of [[corner,label],[label,corner]]){
    for(const segments of [[a,b],[b,a]]){
      wires[0]={primitiveId:'w',net:'VCC',line:segments.flat(2)};
      const [{points}]=await listWires(page);
      const path=points.map(p=>[p.x,p.y]);
      assert.deepEqual(path[0]?.[0]===495?path:path.reverse(),[pin,corner,label]);
    }
  }
  for(const path of [[pin,corner,[475,554],label],[pin,corner,corner,corner],
      [pin,corner,corner,[480,575]],[pin,corner,corner,pin]]){
    wires[0]={primitiveId:'w',net:'VCC',line:path.flat()};
    assert.equal((await listWires(page))[0].points.length,4);
  }
});

test('中断时支线已齐全，核实后只结算，既不重画也不清理图元',async()=>{
  const {state,wires,labels,wire}=fixture();
  assert((await wire()).ok);
  const {sheet}=state.design.eda.intent;
  delete state.design.eda.intent;
  const eda=offline.eda as Record<string,any>;
  let writes=0;
  for(const api of [eda.sch_PrimitiveComponent,eda.sch_PrimitiveAttribute,eda.sch_PrimitiveWire,eda.sch_SourcePrimitiveAttribute])
    for(const method of ['create','modify','delete','addNetLabel'])api[method]=()=>{writes++};
  const result=await wire(nets,true);
  assert(result.ok,JSON.stringify(result));
  assert.equal((result.data as {unchanged?:boolean}).unchanged,true);
  assert.deepEqual(state.design.eda.intent.sheet,sheet);
  assert.equal(wires.length,4);assert.equal(labels.length,4);assert.equal(writes,0);
});

test('工程重开后图框网表不变，导线倒序可接受，拐点偏移、斜线和重复线均拒绝',async()=>{
  const {state,wires,wire}=fixture();
  assert((await wire()).ok);
  const plan=state.design.eda.intent.sheet;
  const [x,y,a,b,u,v]=wires[0].line;
  wires[0].line=[a,b,u,v,a,b,x,y];
  await verifySheet(page,plan);
  for(const line of [[a,b,u,v,a,b,x,y+5],[x,y,a+1,b,u,v],[x,y,u,v]]){
    wires[0].line=line;
    await assert.rejects(verifySheet(page,plan),/导线/);
  }
  wires[0].line=[u,v,a,b,x,y];
  wires.push({...wires[0],primitiveId:'extra'});
  await assert.rejects(verifySheet(page,plan),/导线/);
});

test('增量布线保留既有支线要求，幂等调用和重开按原图框与数量核验',async()=>{
  const {drawing,state,wires,labels,wire}=fixture();
  for(const net of nets)assert.deepEqual((await wire([net])).ok,true);
  const plan=structuredClone(state.design.eda.intent.sheet);
  const {expectedRoutes,...counts}=plan;
  assert.deepEqual(counts,{area,partCount:2,expectedLabels:['GND','GND','VCC','VCC']});
  assert.equal(expectedRoutes.length,4);
  assert(wires.every(w=>w.line.length===6));
  const reopened={...page,sessionId:'reopened'};
  await verifySheet(reopened,plan);
  await assert.rejects(verifySheet(reopened,undefined),/规划/);
  drawing.frame={...frame,minY:10};
  await assert.rejects(verifySheet(reopened,plan),/图框已变化/);
  drawing.frame=frame;
  labels.shift();
  await assert.rejects(verifySheet(reopened,plan),/网标 GND/);
  const same=await wire();
  assert(!same.ok);assert.match(same.error.message,/网标 GND/);
  assert.equal(wires.length,4);
});

test('部分中断后补线仍要求保留支线的网标，不重复绘制',async()=>{
  const {wires,state,labels,wire}=fixture();
  wires.push({primitiveId:'w1',net:'GND',line:[280,380,280,400,300,400]});
  labels.push({primitiveId:'g',parentPrimitiveId:'w1',value:'GND',valueVisible:true});
  const result=await wire(nets,true);
  assert(result.ok,JSON.stringify(result));
  assert.equal(wires.length,4);
  assert.deepEqual(state.design.eda.intent.sheet.expectedLabels.sort(),['GND','GND','VCC','VCC']);
});
