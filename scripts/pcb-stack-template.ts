/** Export only a previously closed isolated coupon. Never export a product project. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import type {StackReading} from '../src/agents/research/pcb-stack-evidence.ts'
import {planStackChanges} from '../src/agents/research/pcb-stack-source.ts'
import type {StackInput} from '../src/agents/research/pcb-stack.ts'
import {projectWindow,receipts} from '../src/agents/research/project-window.ts'
import {READ_LAYERS_JS,type LayerReadback} from '../src/lceda/pcb-layers.ts'
import {projectGuard} from './pcb-layer-probe.ts'
import {applyStackChanges,captureBlank,checkStackDocument,readFactory,stackSession,stackShape} from './pcb-stack-probe.ts'
import {copyTemplate,readTemplateArchive} from './pcb-stack-template-archive.ts'

const sha=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const limit=4*1024*1024
export type Board={projectId:string,pcbUuid:string,pageUuid:string,schematicUuid:string,sessionId:string}

export function readCoupon(get:(name:string)=>unknown){
  const intent=get('intent-create') as {name:string,sessionId:string},created=get('created') as {projectId:string,sessionId:string}
  const board=get('open-reopened') as Board,{projectId,sessionId,pcbUuid,pageUuid,schematicUuid}=board
  const reading=get('reopened') as StackReading,{input}=get('factory') as {input:StackInput}
  assert(/^stack-probe-[a-f\d]{8}-[a-f\d]{3}$/.test(intent.name)&&/^[a-f\d]{32}$/.test(projectId))
  assert([pcbUuid,pageUuid,schematicUuid].every(id=>/^[a-f\d]{16}$/.test(id))&&new Set([pcbUuid,pageUuid,schematicUuid]).size===3)
  assert(created.projectId===projectId&&created.sessionId===intent.sessionId&&created.sessionId?.trim()&&
    sessionId?.trim()&&created.sessionId!==sessionId)
  assert.deepEqual(get('closed-reopened'),{projectId,sessionId})
  assert(reading.projectId===projectId&&reading.pcbUuid===pcbUuid&&reading.sessionId===sessionId)
  assert(reading.phys.length===stackShape(input).physical.length&&planStackChanges(input,reading).ok)
  return {board,name:intent.name,reading,input,createdSession:created.sessionId}
}

export function scope(board:Board,name:string){
  const {projectId,pcbUuid,pageUuid,schematicUuid}=board
  return `const check=async()=>{
    const b=await eda.dmt_Board.getAllBoardsInfo(),s=b?.[0]?.schematic,p=await eda.dmt_Project.getCurrentProjectInfo();
    if((p?.uuid||p?.projectUuid)!==${JSON.stringify(projectId)}||![p.name,p.friendlyName].some(n=>
      typeof n==='string'&&n.replace(/ ?-[2-6]$/,'')===${JSON.stringify(name)})||
      b?.length!==1||b[0].pcb?.uuid!==${JSON.stringify(pcbUuid)}||s?.uuid!==${JSON.stringify(schematicUuid)}||
      s.page?.length!==1||s.page[0].uuid!==${JSON.stringify(pageUuid)})throw Error('IDENTITY');
  };await check();`
}

export const emptyPcb=`for(const kind of ['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad',
  'String','Object','Image','Dimension','Attribute']){
  const items=await eda['pcb_Primitive'+kind].getAll();if(!Array.isArray(items)||items.length)throw Error('OCCUPIED');
}await guard();`

export async function captureTemplate(coupon:ReturnType<typeof readCoupon>,io:LibrarySession,
  record:ReturnType<typeof receipts>,keep:(bytes:Buffer)=>void){
  const {board,name,reading,input}=coupon,{projectId,pcbUuid,pageUuid}=board
  let stage='open',cleanupPending=false,active=''
  try{
    const archive=await projectWindow(io,new Set([coupon.createdSession,board.sessionId]),pending=>{
      cleanupPending=pending
      if(!pending)record('closed',{projectId,sessionId:active})
    },async({read,sessionId,watch,reopen})=>{
      active=sessionId;stage='reopen';record('intent-reopen',{projectId,sessionId})
      await reopen(projectId)
      const check=scope(board,name)
      for(const doc of [pageUuid,pcbUuid]){
        stage=doc===pageUuid?'sheet':'board'
        const guard=projectGuard(projectId,doc)
        assert(await read(check+guard+`const doc=${JSON.stringify(doc)};
          await eda.dmt_EditorControl.openDocument(doc);
          if(await eda.dmt_EditorControl.waitForDocumentReady(doc,20000)!==true)return false;
          await guard();return true;`)===true)
        watch(()=>guard+'await guard();return true;')
        if(doc===pageUuid)assert(await read(check+guard+`await guard();
          for(const type of ['part','netflag','netport','nonElectrical_symbol','short_symbol','offPageConnector','diffPairsFlag','block_symbol']){
            const parts=await eda.sch_PrimitiveComponent.getAll(type);if(!Array.isArray(parts)||parts.length)return false;
          }const wires=await eda.sch_PrimitiveWire.getAll();await guard();return Array.isArray(wires)&&!wires.length;`)===true)
      }
      const empty=check+projectGuard(projectId,pcbUuid)+'await guard();'+emptyPcb
      stage='reading'
      const {stack,source}=await read(empty+`const source=await eda.sys_FileManager.getDocumentSource();
        const stack=${READ_LAYERS_JS};await check();await guard();return {source,stack};`) as {stack:LayerReadback,source:string}
      checkStackDocument(source,pcbUuid,key=>{stage=key})
      const phys=source.split(/\r?\n/).filter(line=>line.includes('LAYER_PHYS'))
      stage='stack';record('reading',{...board,sessionId,phys,stack,sourceSha256:sha(source)})
      assert.deepEqual(phys,reading.phys);assert.deepEqual(stack.stackup,reading.stack.stackup)
      assert(planStackChanges(input,{phys,stack}).ok)
      stage='export';record('intent-export',{projectId,pcbUuid,sessionId,format:'epro2'})
      const raw=await read(empty+`const before=await eda.sys_FileManager.getDocumentSource();
        if(before.slice(before.search(/[\\r\\n]/))!==${JSON.stringify(source.slice(source.search(/[\r\n]/)))})return {error:'drift'};
        await check();await guard();let f;
        try{f=await eda.sys_FileManager.getProjectFile('stack-template',undefined,'epro2')}catch{return {error:'download'}}
        if(!f)return {error:'missing'};
        if(!/\\.epro2$/i.test(f.name)||!Number.isSafeInteger(f.size)||f.size<=0||f.size>${limit})return {error:'format'};
        const bytes=new Uint8Array(await f.arrayBuffer());await check();await guard();
        return bytes.length===f.size?{bytes:Array.from(bytes)}:{error:'size'};`) as {error?:string,bytes?:number[]}
      if(raw?.error&&['drift','download','missing','format','size'].includes(raw.error))stage='export/'+raw.error
      const bytes=raw?.bytes
      assert(!raw?.error&&Array.isArray(bytes)&&bytes.length&&bytes.length<=limit&&bytes.every(b=>Number.isInteger(b)&&b>=0&&b<=255))
      stage='archive';const buffer=Buffer.from(bytes);keep(buffer)
      const meta={bytes:buffer.length,sha256:sha(buffer)};record('archive',meta)
      stage='zip';const files=readTemplateArchive(buffer)
      assert(files.has(name+'.epru'))
      stage='close';return {...meta,entries:files.size}
    })
    const summary={...archive,imported:false,verified:false,deliverable:false}
    record('summary',summary);return summary
  }catch{
    record('stopped',{stage,cleanupPending})
    throw Error(`template stopped at ${stage}, cleanupPending=${cleanupPending}`)
  }
}

type Get=(name:string)=>unknown
export function templateSource(coupon:ReturnType<typeof readCoupon>,archive:Get,twice:Get){
  const {board,reading}=coupon,{projectId,pcbUuid}=board
  const exported=archive('reading') as StackReading & {sourceSha256:string},sessionId=exported.sessionId
  assert.deepEqual(archive('intent-reopen'),{projectId,sessionId})
  assert.deepEqual(archive('intent-export'),{projectId,pcbUuid,sessionId,format:'epro2'})
  assert.deepEqual(archive('closed'),{projectId,sessionId})
  assert(/^[a-f\d]{64}$/.test(exported.sourceSha256))
  assert.deepEqual(exported,{...board,sessionId,stack:reading.stack,phys:reading.phys,sourceSha256:exported.sourceSha256})
  const [a,b]=['first','second'].map(k=>twice(k) as StackReading & {source:string})
  const countOnly=stackShape(coupon.input).n>4
  const extra=countOnly?{sessionId:board.sessionId}:{}
  assert.deepEqual(twice('intent'),{projectId,pcbUuid,...extra});assert.deepEqual(twice('closed'),{projectId,...extra})
  assert(a.sessionId?.trim()&&sessionId?.trim()&&new Set([coupon.createdSession,board.sessionId,sessionId]).size===3)
  if(countOnly){
    assert(a.sessionId===board.sessionId&&'sourceSha256' in reading&&sha(a.source)===reading.sourceSha256)
  }else assert(![coupon.createdSession,board.sessionId,sessionId].includes(a.sessionId))
  for(const r of [a,b]){
    assert.deepEqual(r,{projectId,pcbUuid,sessionId:a.sessionId,source:r.source,stack:reading.stack,phys:reading.phys})
    checkStackDocument(r.source,pcbUuid,()=>{})
  }
  assert(applyStackChanges(b.source,a.source,[],pcbUuid)===b.source)
  return b.source
}

function external(dir:string){
  const root=resolve(dir),rel=relative(realpathSync(resolve(import.meta.dirname,'..')),root)
  assert(!root.startsWith('\\\\')&&(isAbsolute(rel)||rel.startsWith('..'+sep))&&realpathSync(root)===root)
  const file=(name:string)=>{
    const path=join(root,name),s=lstatSync(path)
    assert(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=limit&&realpathSync(path)===path)
    return readFileSync(path)
  }
  return {file,get:(key:string)=>JSON.parse(file(key+'.json').toString('utf8')) as unknown}
}

export function prepareTemplate(probeDir:string,exportDir:string,request:string,factoryDir:string){
  const probe=external(probeDir),exported=external(exportDir),coupon=readCoupon(probe.get)
  const checked=readFactory(request,factoryDir)
  assert.deepEqual(probe.get('factory'),checked.factory)
  const source=templateSource(coupon,exported.get,external(join(probeDir,'read-twice')).get)
  const original=exported.file('original.epro2'),originalSha256=sha(original)
  assert.deepEqual(exported.get('archive'),{bytes:original.length,sha256:originalSha256})
  const bytes=copyTemplate(coupon,source,original),sha256=sha(bytes)
  const addedDefinitions=stackShape(checked.input).n-2
  const summary={bytes:bytes.length,sha256,originalSha256,sourceSha256:sha(source),profile:checked.input.profile,
    addedDefinitions,addedPhysical:2*addedDefinitions,changedPhysical:1,imported:false,verified:false,deliverable:false}
  return {bytes,sha256,coupon,...checked,summary}
}

function save(dir:string,name:string,bytes:Buffer){
  assert.equal(realpathSync(dir),dir)
  const file=join(dir,name);writeFileSync(file,bytes,{mode:0o600,flag:'wx'})
  assert(readFileSync(file).equals(bytes))
}

async function main([action,probe,output,...rest]:string[]){
  if(action==='collect'){
    assert(rest.length===2)
    const {input,factory}=readFactory(probe,output);assert(stackShape(input).n>4)
    const dir=drawDirectory(rest[0]),exported=drawDirectory(rest[1])
    assert(dir.ok&&exported.ok&&relative(dir.value,exported.value))
    const twice=join(dir.value,'read-twice'),io=stackSession()
    for(const d of [dir.value,twice,exported.value])mkdirSync(d,{mode:0o700})
    const record=receipts(dir.value);record('factory',factory)
    await captureBlank(input,io,record,receipts(twice))
    const coupon=readCoupon(external(dir.value).get)
    const summary=await captureTemplate(coupon,io,receipts(exported.value),bytes=>save(exported.value,'original.epro2',bytes))
    console.log(JSON.stringify({profile:input.profile,...summary}));return
  }
  if(action==='prepare'){
    assert(rest.length===3)
    const dir=drawDirectory(rest[2]);assert(dir.ok)
    const {bytes,summary}=prepareTemplate(probe,output,rest[0],rest[1])
    mkdirSync(dir.value,{mode:0o700});save(dir.value,'template.epro2',bytes);receipts(dir.value)('summary',summary)
    console.log(JSON.stringify(summary));return
  }
  assert(action==='export'&&!rest.length)
  const coupon=readCoupon(external(probe).get),dir=drawDirectory(output);assert(dir.ok)
  const io=cliSession();mkdirSync(dir.value,{mode:0o700})
  const summary=await captureTemplate(coupon,io,receipts(dir.value),bytes=>save(dir.value,'original.epro2',bytes))
  console.log(JSON.stringify(summary))
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  await main(process.argv.slice(2)).catch(error=>{
    console.error(/^(template|stack probe) stopped at /.test(String(error?.message))?error.message:
      '用法 node scripts/pcb-stack-template.ts collect <六或八层请求> <板厂资料> <新试片目录> <新导出目录> 或 export <试片回执> <仓外新目录> 或 prepare <试片回执> <导出回执> <请求> <板厂资料> <仓外新目录>。')
    process.exitCode=1
  })
}
