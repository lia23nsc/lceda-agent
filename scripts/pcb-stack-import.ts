/** Isolated template import. Never alter the source project or submit a board for manufacture. */
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import {projectWindow,receipts} from '../src/agents/research/project-window.ts'
import {freshBoardProbe} from '../src/tools/eda.ts'
import {projectGuard} from './pcb-layer-probe.ts'
import {READ_LAYERS_JS} from '../src/lceda/pcb-layers.ts'
import {verifyStackEvidence,type StackReading} from '../src/agents/research/pcb-stack-evidence.ts'
import {planStackChanges} from '../src/agents/research/pcb-stack-source.ts'
import {planStack,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {applyStackChanges,checkStackDocument} from './pcb-stack-probe.ts'
import {emptyPcb,prepareTemplate,type Board} from './pcb-stack-template.ts'
import {sourceSessions} from './pcb-stack-receipts.ts'

const sha=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const limit=4*1024*1024
type Target=Omit<Board,'sessionId'>
type Source={input:StackInput,bytes:Buffer,sha256:string,original:string,sourceName:string,
  board:Omit<Target,'projectId'>,prior:readonly string[]}
type Owner={uuid:string,friendlyName:string,teamUuid:string}

function identity(target:Target,name:string,team:string,doc:string){
  const {projectId,pcbUuid,schematicUuid,pageUuid}=target
  return projectGuard(projectId,doc)+`const check=async()=>{
    const q=await eda.dmt_Project.getProjectInfo(${JSON.stringify(projectId)}),b=await eda.dmt_Board.getAllBoardsInfo();
    const p=await eda.dmt_Project.getCurrentProjectInfo(),s=b?.[0]?.schematic;
    if((p?.uuid||p?.projectUuid)!==${JSON.stringify(projectId)}||q?.uuid!==${JSON.stringify(projectId)}||
      q?.friendlyName!==${JSON.stringify(name)}||q?.teamUuid!==${JSON.stringify(team)}||
      p.friendlyName!=null&&p.friendlyName!==q.friendlyName||p.teamUuid!=null&&p.teamUuid!==q.teamUuid||
      b?.length!==1||b[0].pcb?.uuid!==${JSON.stringify(pcbUuid)}||s?.uuid!==${JSON.stringify(schematicUuid)}||
      s.page?.length!==1||s.page[0].uuid!==${JSON.stringify(pageUuid)})throw Error('IDENTITY');
  };await check();`
}

const emptySheet=`for(const type of ['part','netflag','netport','nonElectrical_symbol','short_symbol','offPageConnector','diffPairsFlag','block_symbol']){
  const rows=await eda.sch_PrimitiveComponent.getAll(type);if(!Array.isArray(rows)||rows.length)return false;
}const wires=await eda.sch_PrimitiveWire.getAll();await guard();return Array.isArray(wires)&&!wires.length;`

/** One new project, two independent sessions. An uncertain import or save is never replayed. */
export async function captureCopy(source:Source,io:LibrarySession,record:ReturnType<typeof receipts>,settle:()=>Promise<void>=()=>delay(1200)){
  assert(source&&Buffer.isBuffer(source.bytes)&&source.bytes.length>0&&source.bytes.length<=limit&&
    /^[a-f\d]{64}$/.test(source.sha256)&&sha(source.bytes)===source.sha256&&
    /^[a-f\d]{32}$/.test(source.original)&&/^stack-probe-[a-f\d]{8}-[a-f\d]{3}$/.test(source.sourceName))
  assert(planStack(source.input).ok)
  const name='stack-copy-'+randomUUID().slice(0,8),seen=new Set(source.prior)
  assert(seen.size===source.prior.length&&source.prior.every(id=>typeof id==='string'&&id.trim()===id&&id))
  let projectId='',team='',stage='',cleanupPending=false,target:Target|undefined
  async function take(label:'saved'|'reopened'){
    let active='';stage=label+'/open'
    return projectWindow(io,seen,pending=>{
      cleanupPending=pending
      if(!pending)record('closed-'+label,{projectId,sessionId:active})
    },async({read,sessionId,watch,reopen,bind})=>{
      active=sessionId
      if(label==='saved'){
        stage='import/source'
        const p=await read(`return await eda.dmt_Project.getProjectInfo(${JSON.stringify(source.original)});`) as Owner
        assert(p?.uuid===source.original&&p.friendlyName===source.sourceName&&typeof p.teamUuid==='string'&&p.teamUuid.trim())
        team=p.teamUuid
        record('intent-import',{sourceProjectId:source.original,sourceName:source.sourceName,sourceSha256:source.sha256,
          bytes:source.bytes.length,newProjectName:name,teamUuid:team,sessionId})
        stage='import/write'
        const created=await read(`const bytes=Uint8Array.from(atob(${JSON.stringify(source.bytes.toString('base64'))}),c=>c.charCodeAt(0));
          const file=new File([bytes],${JSON.stringify(name+'.epro2')},{type:'application/octet-stream'});
          if(await eda.dmt_Project.getCurrentProjectInfo()!=null||await eda.dmt_Project.getReadyState()!=='notLoaded')return null;
          const created=await eda.sys_FileManager.importProjectByProjectFile(file,'JLCEDA Pro',
            {importOption:'ImportDocument'},{operation:'New Project',newProjectOwnerTeamUuid:${JSON.stringify(team)},
              newProjectName:${JSON.stringify(name)},newProjectFriendlyName:${JSON.stringify(name)}});
          return created?{uuid:created.uuid,friendlyName:created.friendlyName,teamUuid:created.teamUuid}:null;`) as Owner
        stage='import/receipt'
        assert(created&&created.friendlyName===name&&created.teamUuid===team&&typeof created.uuid==='string'&&
          created.uuid.toLowerCase()!==source.original&&/^[a-f\d]{32}$/i.test(created.uuid))
        projectId=created.uuid;record('imported',{...created,sessionId,sha256:source.sha256})
        await settle()
      }
      stage=label+'/load';record('intent-'+label,{projectId,sessionId})
      const current=await read(`const p=await eda.dmt_Project.getCurrentProjectInfo();
        if(p)return p.uuid||p.projectUuid||false;return await eda.dmt_Project.getReadyState()==='notLoaded'?null:false;`)
      if(current===null)await reopen(projectId)
      else {assert(label==='saved'&&current===projectId);await bind(projectId)}
      stage=label+'/board'
      const {pcbUuid,schematicUuid,pageUuid}=await read(freshBoardProbe) as Target
      const ids=[pcbUuid,schematicUuid,pageUuid]
      assert(ids.every(id=>typeof id==='string'&&/^[a-f\d]{16}$/i.test(id))&&new Set(ids).size===3)
      assert.deepEqual({pcbUuid,schematicUuid,pageUuid},source.board)
      const board={projectId,pcbUuid,schematicUuid,pageUuid}
      target??=board;assert.deepEqual(target,board);record('open-'+label,{...board,sessionId})
      for(const doc of [pageUuid,pcbUuid]){
        stage=label+(doc===pageUuid?'/sheet':'/pcb')
        const scope=identity(board,name,team,doc)
        assert(await read(scope+`const doc=${JSON.stringify(doc)};await eda.dmt_EditorControl.openDocument(doc);
          if(await eda.dmt_EditorControl.waitForDocumentReady(doc,20000)!==true)return false;
          await check();await guard();return true;`)===true)
        watch(()=>scope+'await guard();return true;')
        if(doc===pageUuid)assert(await read(scope+'await guard();'+emptySheet)===true)
      }
      const empty=identity(board,name,team,pcbUuid)+'await guard();'+emptyPcb
      const observe=async(key:string)=>{
        stage=key+'/read'
        const {source:raw,stack}=await read(empty+`const source=await eda.sys_FileManager.getDocumentSource();
          const stack=${READ_LAYERS_JS};await check();await guard();return {source,stack};`) as {source:string,stack:StackReading['stack']}
        checkStackDocument(raw,pcbUuid,step=>{stage=key+'/'+step})
        const phys=raw.split(/\r?\n/).filter(line=>line.includes('LAYER_PHYS'))
        const reading={projectId,pcbUuid,sessionId,phys,stack,sourceSha256:sha(raw)}
        record(key,reading);return {reading,raw}
      }
      if(label==='saved'){
        const {reading,raw}=await observe('before')
        stage='before/stack';const match=planStackChanges(source.input,reading)
        assert(match.ok&&!match.value.changes.length)
        record('intent-save',{projectId,pcbUuid,sessionId,sourceSha256:reading.sourceSha256})
        stage='saved/save'
        const saved=await read(empty+`const current=await eda.sys_FileManager.getDocumentSource();
          if((${applyStackChanges.toString()})(current,${JSON.stringify(raw)},[],${JSON.stringify(pcbUuid)})!==current)return false;
          await check();await guard();return await eda.pcb_Document.save();`)
        record('save',{saved});assert(saved===true);await settle()
      }
      return (await observe(label)).reading
    })
  }
  try{
    const saved=await take('saved'),reopened=await take('reopened')
    assert(target);return {input:source.input,target,name,team,saved,reopened}
  }catch{
    record('stopped',{stage,cleanupPending,projectId:projectId||null})
    throw Error(`stack import stopped at ${stage}, cleanupPending=${cleanupPending}`)
  }
}

async function main([probe,archive,request,factoryDir,output,...rest]:string[]){
  assert(probe&&archive&&request&&factoryDir&&output&&!rest.length)
  const dir=drawDirectory(output);assert(dir.ok)
  const prepared=prepareTemplate(probe,archive,request,factoryDir),prior=sourceSessions(probe,archive,prepared)
  const {coupon,bytes,sha256,input,documents,factory,summary}=prepared,{projectId:original,sessionId,...board}=coupon.board
  const io=cliSession({timeoutMs:120000});mkdirSync(dir.value,{mode:0o700})
  const record=receipts(dir.value);record('template',summary);record('factory',factory)
  const source={input,bytes,sha256,original,sourceName:coupon.name,board,prior}
  const seed=await captureCopy(source,io,record)
  const result=verifyStackEvidence(input,documents,seed.target,seed.saved,seed.reopened)
  record('verification',result)
  const report={profile:input.profile,imported:true,verified:result.ok,deliverable:false,
    referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'}
  record('summary',report);console.log(JSON.stringify(report))
  if(!result.ok)process.exitCode=1
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  await main(process.argv.slice(2)).catch(error=>{
    console.error(String(error?.message).startsWith('stack import stopped at ')?error.message:
      '用法 node scripts/pcb-stack-import.ts <试片回执> <原始导出回执> <请求> <板厂资料> <仓外全新目录>')
    process.exitCode=1
  })
}
