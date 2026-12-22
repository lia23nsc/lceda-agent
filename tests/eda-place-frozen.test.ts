import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import type {ToolContext} from '../src/agent/types.ts';

// Keep the registry, placement logic and generated SDK script real, replace only the CLI.
const target=new URL('../src/lceda/cli.ts',import.meta.url).href;
const hook=registerHooks({load(url,context,next){
  if(url!==target)return next(url,context);
  return {shortCircuit:true,format:'module',source:`
    export const offline={},locateCli=()=>({path:'offline'});
    export class CliError extends Error {}
    export const runCli=()=>{throw Error('禁止启动客户端')},listSessions=runCli,openProject=runCli;
    export async function invoke(id,code,opts){
      if(code.includes('sch_PrimitiveComponent.create(')&&opts.retries!==0)throw Error('放置禁止自动重试');
      return {ok:true,value:await new Function('eda','return (async()=>{'+code+'})()')(offline.eda)};
    }`};
}});
const {offline}=await import('../src/lceda/cli.ts') as unknown as {offline:{eda:object}};
assert(offline);
const {createRegistry}=await import('../src/tools/index.ts');
hook.deregister();

const frozen={libraryUuid:'system',deviceUuid:'dev',symbolUuid:'sym',footprintUuid:'fp'};
const input={lcsc:'C123',selectedName:'Part-A',designator:'U1',x:320,y:400};
function fixture(){
  const device={uuid:'dev',libraryUuid:'system',name:'Part-A',
    association:{symbolUuid:'sym',footprintUuid:'fp',symbol:{libraryUuid:'system',uuid:'sym'},footprint:{libraryUuid:'system',uuid:'fp'}},
    property:{supplier:'LCSC',supplierId:'C123',manufacturerId:'Part-A',otherProperty:{'Supplier Part':'C123'}}};
  const state={sessionId:'sid',projectId:'project',pageUuid:'page',schematicName:'sch',pageName:'P1'};
  const ctx={session:{state:{design:{eda:state}}}} as unknown as ToolContext;
  const calls={get:[] as unknown[],search:[] as string[],create:[] as unknown[]};
  const current={library:'system',page:'page',switchPage:false};
  const instance={primitiveId:'p1',designator:'U?',component:{libraryUuid:'system',uuid:'dev'},
    symbol:{libraryUuid:'system',uuid:'sym'},footprint:{libraryUuid:'system',uuid:'fp'}};
  offline.eda={
    dmt_Project:{getCurrentProjectInfo:()=>({uuid:'project'})},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:current.page})},
    lib_LibrariesList:{getSystemLibraryUuid:()=>current.library},
    lib_Device:{search:(key:string)=>{calls.search.push(key);return [{uuid:'different',libraryUuid:'system',name:'Part-A',supplierId:'C123'}]},
      get:(...args:unknown[])=>{calls.get.push(args);if(current.switchPage)current.page='other';return device}},
    sch_PrimitiveComponent:{create:(...args:unknown[])=>{calls.create.push(args);return {getState_PrimitiveId:()=>'p1'}},
      getAll:async()=>[instance],modify:()=>true},
    sch_SourcePin:{getGeometry:()=>({value:[{pinNumber:'1',pinName:'IN',x:300,y:400}]})},
  };
  const place=(overrides:object={})=>createRegistry().call('eda_place',{...input,frozen,...overrides},ctx);
  return {device,calls,current,state,place,instance};
}

test('冻结器件按 UUID 精确获取，跳过同名同 C 码的搜索结果，返回系统库四项身份',async()=>{
  const {calls,place}=fixture();
  const result=await place();
  assert(result.ok);
  assert.deepEqual(calls,{search:[],get:[['dev','system']],create:[[{libraryType:'DEVICE',libraryUuid:'system',uuid:'dev'},320,400]]});
  assert.deepEqual((result.data as any).frozen,frozen);
  assert.deepEqual((result.data as any).instance,frozen);
});

test('创建调用内按图元回读，实例来自异库、缺失或替换时不可作为放置凭证',async()=>{
  for(const mode of ['library','id','symbol','missing']){
    const {instance,calls,place}=fixture();
    if(mode==='library')instance.footprint.libraryUuid='foreign';
    if(mode==='id')instance.primitiveId='different';
    if(mode==='symbol')instance.symbol.uuid='other';
    if(mode==='missing')instance.component.uuid='';
    assert.equal((await place()).ok,false,mode);
    assert.equal(calls.create.length,1);
  }
});

test('冻结输入残缺、额外字段或缺少名称，禁止降级到搜索',async()=>{
  for(const patch of [{frozen:null},{frozen:{...frozen,symbolUuid:''}},{frozen:{...frozen,extra:1}},
    {frozen:{...frozen,libraryUuid:'project'}},{selectedName:undefined},{selectedName:' '}]){
    const {calls,place}=fixture();
    assert.equal((await place(patch)).ok,false);
    assert.deepEqual(calls,{search:[],get:[],create:[]});
  }
});

test('设备、关联、订单或供应商任一身份漂移时写入次数为零',async()=>{
  for(const [path,value] of Object.entries({libraryUuid:'foreign',uuid:'other',name:'Part-B',
    'association.symbolUuid':'other','association.footprintUuid':null,'association.symbol.uuid':'other',
    'association.footprint.uuid':'other','association.symbol.libraryUuid':'foreign','association.footprint.libraryUuid':'foreign',
    'association.symbols':[{isPrimary:true,uuid:'other',libraryUuid:'system'}],
    'property.supplier':'other','property.supplierId':undefined,'property.manufacturerId':'Part-B',
    'property.otherProperty.Supplier Part':'C999'})){
    const {device,calls,place}=fixture();
    const keys=path.split('.'),last=keys.pop()!;
    keys.reduce((o,k)=>o[k],device as Record<string,any>)[last]=value;
    const result=await place();
    assert(!result.ok,path);
    assert.equal(result.error.code,'IDENTITY_MISMATCH',path);
    assert.deepEqual(calls.create,[],path);
    assert.deepEqual(calls.search,[],path);
  }
});

test('系统库变更、图页未绑定或查询期间切页均不得放置',async()=>{
  for(const mode of ['library','page','switch']){
    const {calls,place,state,current}=fixture();
    if(mode==='library')current.library='other';
    if(mode==='page')state.pageUuid='';
    if(mode==='switch')current.switchPage=true;
    assert.equal((await place()).ok,false,mode);
    assert.deepEqual(calls.create,[]);
    assert.deepEqual(calls.search,[]);
  }
});

test('未冻结的旧入口沿用 C 码搜索且不签发冻结回执',async()=>{
  const {calls,place}=fixture();
  const result=await place({frozen:undefined});
  assert(result.ok);
  assert.deepEqual(calls.search,['C123']);
  assert.deepEqual(calls.get,[]);
  assert.equal('frozen' in (result.data as object),false);
});
