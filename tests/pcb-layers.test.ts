import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { ToolContext } from '../src/agent/types.ts';
import { contextFromGeometry } from '../src/kernel/checker/dfm.ts';

const target = new URL('../src/lceda/cli.ts', import.meta.url).href;
const hook = registerHooks({ load(url, context, next) {
  if (url !== target) return next(url, context);
  return { shortCircuit: true, format: 'module', source: `
    export const offline = {}, locateCli = () => ({ path: 'offline' });
    export class CliError extends Error {}
    export async function invoke(id, code, options) {
      return { ok: true, value: await new Function('eda', '__CLI__',
        'return (async()=>{' + code + '})()')(offline.eda, {args: options.cliArgs}) };
    }` };
}});
const { offline } = await import('../src/lceda/cli.ts') as unknown as { offline: { eda: object } };
assert(offline);
const { extractPcbGeometry } = await import('../src/lceda/extract.ts');
const { edaPcbRoute } = await import('../src/tools/eda-route.ts');
const { edaPcbPour } = await import('../src/tools/eda-pour.ts');
const { edaPcbSync, edaPcbLayout } = await import('../src/tools/eda-pcb.ts');
const { edaReview } = await import('../src/tools/eda-review.ts');
const { clearPcb } = await import('../src/lceda/workflow.ts');
hook.deregister();

const toolCtx = {session:{state:{design:{eda:{sessionId:'s',projectId:'p',schematicName:'S',pageName:'P'}}}}} as ToolContext;
const extract = () => extractPcbGeometry({sessionId:'s', projectId:'p', schematicName:'S', pageName:'P'}, 'board');
const layer = (id:number, type='SIGNAL', layerStatus=1) => ({id, type, layerStatus});
function stack(...ids:number[]) {
  return {layers:ids.map((layerId,i)=>({kind:'copper', layerId, zIndex:i*2}))};
}
function fixture(count?:unknown, layers?:unknown, stackup?:unknown) {
  const touched:string[] = [];
  const empty = { getAll: async(): Promise<unknown[]>=>[] };
  const eda = {
    dmt_Board:{getAllBoardsInfo:async()=>[{pcb:{uuid:'board'}, schematic:{uuid:'sch'}}]},
    dmt_Pcb:{getAllPcbsInfo:async()=>[{uuid:'board'}]},
    dmt_EditorControl:{openDocument:async()=>true, waitForDocumentReady:async()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:'board'})},
    pcb_Layer:{getAllLayers:async()=>layers, getTheNumberOfCopperLayers:async()=>count, getStackup:async()=>stackup},
    pcb_PrimitivePad:empty, pcb_PrimitiveLine:empty, pcb_PrimitiveComponent:empty, pcb_PrimitiveVia:empty,
    pcb_PrimitivePolyline:{getAll:async()=>[{layer:11,polygon:{getSource:()=>[0,0,'L',500,0,500,500,0,500,0,0]}}]},
    pcb_Document:{startCalculatingRatline:async()=>touched.push('prepare'), getRatlines:async()=>({items:[]}), save:async()=>true,
      autoLayout:async()=>touched.push('layout'),importChanges:async()=>{touched.push('sync');throw Error('unexpected sync');}},
    pcb_Drc:{getCurrentRuleConfiguration:async()=>{touched.push('rules'); return null;},check:async()=>true},
    pcb_PrimitivePour:{...empty,create:async()=>touched.push('pour')},
    pcb_MathPolygon:{createPolygon:async()=>({})},
  };
  offline.eda = eda;
  return {eda,touched};
}

test('absent copper layer APIs cannot silently pass a two-layer DFM check', async()=>{
  const {eda} = fixture();
  eda.pcb_Layer.getTheNumberOfCopperLayers = async()=>{throw Error('unavailable');};
  const result = await extract();
  assert.equal(result.layerCount, null);
  assert.equal(result.geometry.layerCount, null);
  assert.equal(contextFromGeometry(result.geometry).layerCount, undefined);
});

test('hidden PLANE counts, inactive layers and masks do not. Physical order follows zIndex', async()=>{
  const physical = stack(1,16,15,2);
  physical.layers.reverse();
  physical.layers.push({kind:'dielectric',layerId:0,zIndex:1});
  fixture(4,[layer(1),layer(2),layer(15),layer(16,'PLANE',2),layer(17,'SIGNAL',0),layer(3,'SILKSCREEN')],physical);
  const result = await extract();
  assert.equal(result.geometry.layerCount, 4);
  assert.equal(contextFromGeometry(result.geometry).layerCount, 4);
  assert.deepEqual(result.layers.copperOrder,[1,16,15,2]);
  assert.deepEqual(result.layers.activeCopper,[1,2,15,16]);
  assert.equal(result.layers.issue,null);
});

test('explicit count without a stack does not fabricate physical order', async()=>{
  fixture(6);
  const result = await extract();
  assert.equal(result.layerCount,6);
  assert.equal(result.layers.copperOrder,null);
  assert.equal(result.layers.activeCopper,null);
});

test('conflicting layer counts, duplicate IDs and ambiguous z order invalidate evidence', async()=>{
  const two = [layer(1),layer(2)];
  for (const args of [
    [2,[...two, layer(15),layer(16,'PLANE',2)]], [2,[layer(1),layer(1)]],
    [4,[...two,layer(15),layer(16)],stack(1,2)],
    [2,two,stack(1,15,16,2)], [2,two,{layers:stack(1,2).layers.map(l=>({...l,zIndex:1}))}],
    [2,two,stack(2,1)], ['2',two], [2,[layer(1),layer(2,'SIGNAL',9)]], [2,[]],
  ]) {
    fixture(...args);
    const result = await extract();
    assert.equal(result.layerCount,null);
    assert.ok(result.layers.issue);
    assert.equal(result.layers.copperOrder,null);
  }
});

test('only confirmed through vias get a copper span in stack order', async()=>{
  const ids = [1,16,15,2];
  const {eda} = fixture(4,ids.map(id=>layer(id)),stack(...ids));
  const vias = [{getState_ViaType:()=>0,getState_DesignRuleBlindViaName:()=>''},{viaType:1,designRuleBlindViaName:'blind'}, {}, {viaType:0,designRuleBlindViaName:'conflict'}];
  eda.pcb_PrimitiveVia = {getAll:async()=>vias};
  const viaGeometry = (await extract()).geometry.vias!;
  assert.deepEqual(viaGeometry.map(v=>v.copperSpan),[ids,null,null,null]);
  assert.deepEqual(viaGeometry.map(v=>v.layerId),[null,null,null,null]);
  eda.pcb_Layer.getStackup = async()=>undefined;
  assert.equal((await extract()).geometry.vias![0].copperSpan,null);
});

test('wrong active PCB or timeout prevents extraction', async()=>{
  const {eda} = fixture(2,[layer(1),layer(2)],stack(1,2));
  eda.dmt_SelectControl.getCurrentDocumentInfo = async()=>({uuid:'other'});
  await assert.rejects(extract);
  eda.dmt_SelectControl.getCurrentDocumentInfo = async()=>({uuid:'board'});
  eda.dmt_EditorControl.waitForDocumentReady = async()=>false;
  await assert.rejects(extract);
});

test('unknown and multilayer boards are blocked before changing presets, routing or pouring', async()=>{
  for (const args of [[],[4,[layer(1),layer(2),layer(15),layer(16,'PLANE',2)],stack(1,15,16,2)]]) {
    const {touched} = fixture(...args);
    for (const engine of ['official','astar'] as const) {
      const result = await edaPcbRoute({engine,rulesPreset:'fine'},toolCtx);
      assert.equal(result.ok,false);
      assert.match(result.error?.message ?? '',/铜层|叠层/);
    }
    const pour = await edaPcbPour({layers:[1,2]},toolCtx);
    assert.equal(pour.ok,false);
    assert.match(pour.error?.message ?? '',/铜层|叠层/);
    assert.deepEqual(touched,[]);
  }
});

test('unsupported layer requests never fall back to a top-layer route', async()=>{
  const {touched} = fixture(2,[layer(1),layer(2)],stack(1,2));
  for (const result of [await edaPcbRoute({layers:[15]},toolCtx),await edaPcbPour({layers:[1,15]},toolCtx)]) {
    assert.equal(result.ok,false);
  }
  assert.deepEqual(touched,[]);
});

test('a stack change aborts the remaining traces even if the next read would match',async()=>{
  const {eda,touched}=fixture(2,[layer(1),layer(2)],stack(1,2));
  let reads=0;
  eda.pcb_Layer.getTheNumberOfCopperLayers=async()=>++reads===2?4:2;
  const ratline={net:'SIG',start:{x:10,y:10},end:{x:60,y:10}};
  offline.eda={...eda,
    pcb_Document:{...eda.pcb_Document,getRatlines:async()=>({items:[ratline,ratline]})},
    pcb_PrimitiveLine:{...eda.pcb_PrimitiveLine,create:async()=>touched.push('route')},
  };
  const result=await edaPcbRoute({style:'straight'},toolCtx);
  assert.deepEqual(touched,['prepare']);
  assert.equal(result.ok,false);
  assert.match(result.error?.message ?? '',/铜层|叠层/);
});

test('refuse sync and layout before clearing existing copper on unsupported boards', async()=>{
  for (const args of [[],[4,[layer(1),layer(2),layer(15),layer(16)],stack(1,15,16,2)]]) {
    const {touched} = fixture(...args);
    for (const result of [await edaPcbSync({},toolCtx),await edaPcbLayout({engine:'auto'},toolCtx),await edaPcbLayout({engine:'cluster'},toolCtx)]) {
      assert.equal(result.ok,false);
      assert.match(result.error.message,/铜层|叠层/);
    }
    assert.deepEqual(touched,[]);
  }
});

test('read-only review reports layer evidence separately from official DRC', async()=>{
  for (const count of [null,2,4]) {
    const ids = count === 2 ? [1,2] : [1,15,16,2];
    if (count === null) fixture();
    else fixture(count,ids.map(id=>layer(id)), stack(...ids));
    const review = await edaReview({scope:'pcb'},toolCtx);
    assert.equal(review.ok,true);
    const value = review.data as {verdict:string,pcb:{layers:{layerCount:number|null},drc:{source:string}}};
    assert.equal(value.pcb.drc.source,'official');
    assert.equal(value.pcb.layers.layerCount,count);
    assert.equal(value.verdict,count===2 ? 'pass' : 'fail');
  }
});

test('known two-layer reference can reach the write operation even if a copper layer is hidden', async()=>{
  const {touched} = fixture(2,[layer(1),layer(2,'SIGNAL',2)],stack(1,2));
  const result = await edaPcbPour({layers:[1]},toolCtx);
  assert.equal(result.ok,true);
  assert.deepEqual(touched,['pour']);
});

const cleanupTarget = {sessionId:'s',projectId:'p',pcbUuid:'board'};
function cleanupFixture() {
  const {eda,touched} = fixture(2,[layer(1),layer(2)],stack(1,2));
  const state = {active:'board', project:'p', switchOnDelete:false, changeStackOnDelete:false};
  const lines = [{primitiveId:'trace',layer:2},{primitiveId:'outline',layer:11},{primitiveId:'silk',layer:3}];
  const vias = [{primitiveId:'via'}];
  const remove = (items: typeof vias, ids:string[]) => {
    for (const id of ids) {
      touched.push(id);
      items.splice(items.findIndex(item=>item.primitiveId===id),1);
    }
    if (state.switchOnDelete) state.active='other';
    if (state.changeStackOnDelete) eda.pcb_Layer.getTheNumberOfCopperLayers=async()=>4;
  };
  offline.eda={...eda,
    dmt_Project:{getCurrentProjectInfo:async()=>({uuid:state.project})},
    dmt_SelectControl:{getCurrentDocumentInfo:async()=>({uuid:state.active})},
    pcb_PrimitiveLine:{getAll:async()=>lines,delete:async(ids:string[])=>remove(lines,ids)},
    pcb_PrimitiveVia:{getAll:async()=>vias,delete:async(ids:string[])=>remove(vias,ids)},
  };
  return {state,touched,eda};
}

test('board cleanup refuses nonmatching project, PCB or layer evidence without deletes', async()=>{
  for (const fault of ['project','pcb','target','layer']) {
    const {state,touched,eda} = cleanupFixture();
    if (fault==='project') state.project='other';
    if (fault==='pcb') state.active='other';
    if (fault==='layer') eda.pcb_Layer.getTheNumberOfCopperLayers=async()=>4;
    const target = fault==='target' ? {...cleanupTarget,pcbUuid:'missing'} : cleanupTarget;
    assert.equal((await clearPcb(target).catch(()=>({ok:false}))).ok,false);
    assert.deepEqual(touched,[]);
  }
});

test('board cleanup preserves non-copper lines and stops immediately after a document switch',async()=>{
  const normal=cleanupFixture();
  assert.deepEqual(await clearPcb(cleanupTarget),{ok:true,lines:1,vias:1});
  assert.deepEqual(normal.touched,['trace','via']);
  const changed=cleanupFixture();
  changed.state.switchOnDelete=true;
  assert.equal((await clearPcb(cleanupTarget).catch(()=>({ok:false}))).ok,false);
  assert.deepEqual(changed.touched,['trace']);
  const stackChanged=cleanupFixture();
  stackChanged.state.changeStackOnDelete=true;
  assert.equal((await clearPcb(cleanupTarget).catch(()=>({ok:false}))).ok,false);
  assert.deepEqual(stackChanged.touched,['trace']);
});

test('PCB sync never removes drawing lines outside the active copper layers',async()=>{
  const {touched}=cleanupFixture();
  await edaPcbSync({resetTraces:true},toolCtx);
  assert.deepEqual(touched,['trace','sync']);
});
