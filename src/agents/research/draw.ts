import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {lstatSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs'
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path'
import {Session} from '../../agent/session.ts'
import type {LlmProvider,ToolContext,ToolResult} from '../../agent/types.ts'
import {comparePinNets,parseProtelNetlist,type PinNet} from '../../lceda/schematic-netlist.ts'
import {auditSheet,sheetProbe,type SheetIntent} from '../../lceda/schematic-sheet.ts'
import {ensureProject,pageGuard} from '../../lceda/workflow.ts'
import {freshBoardProbe,freshSessionProbe} from '../../tools/eda.ts'
import {createRegistry} from '../../tools/index.ts'
import {schematic} from '../open-schematic.ts'
import {reject,type Gate} from './fact.ts'
import {cliSession,type LibrarySession} from './library-session.ts'
import {lockDesign,verifyInstance,verifyPlaced,type InstanceBinding,type VerifiedDesign} from './placed.ts'
import {runSheets,type SavedSheets} from './sheet-run.ts'
import {activateSheet} from './sheet-readback.ts'
import type {SheetContext,SheetIO} from './sheet-draw.ts'
import type {SheetInput} from './sheets.ts'

export type Readback=Awaited<ReturnType<typeof verifyPlaced>> & {sessionId:string,nets:PinNet[],erc:{errors:number,warnings:number}}
export type DrawSession=LibrarySession & {
  create:(id:string)=>Promise<{projectId:string,reused:boolean}>
  call:(tool:string,input:Record<string,unknown>,ctx:ToolContext)=>Promise<ToolResult>
}
type Board={schematicUuid:string,pageUuid:string,schematicName:string,pageName:string,boardName:string}

function desktop():DrawSession{
  const registry=createRegistry()
  return {...cliSession(),create:id=>ensureProject(id,'wish-eda-'+randomUUID().slice(0,12)),
    call:(tool,input,ctx)=>registry.call(tool,input,ctx)}
}

export function drawDirectory(path:string):Gate<string>{
  try{
    const dir=resolve(path),repo=realpathSync(resolve(import.meta.dirname,'../../..'))
    const rel=relative(repo,dir),parent=dirname(dir)
    assert(path.trim()&&!dir.startsWith('\\\\')&&(isAbsolute(rel)||rel.startsWith('..'+sep)))
    assert(realpathSync(parent)===parent&&lstatSync(parent).isDirectory()&&!lstatSync(dir,{throwIfNoEntry:false}))
    return {ok:true,value:dir,warnings:[]}
  }catch{return reject('INPUT_INVALID','/draw/input','operator','请指定仓库外尚未创建的目录，父目录须已存在')}
}

function newDirectory(path:string){
  const target=drawDirectory(path)
  assert(target.ok)
  const dir=target.value
  mkdirSync(dir,{mode:0o700})
  assert.equal(realpathSync(dir),dir)
  return dir
}

async function sessions(io:DrawSession){
  const rows=await io.list()
  assert(Array.isArray(rows)&&[...rows].every(s=>typeof s?.sessionId==='string'&&s.sessionId.trim()&&s.status))
  return rows as {sessionId:string,status:string}[]
}

const blank=`return await eda.dmt_Project.getCurrentProjectInfo()==null&&await eda.dmt_Project.getReadyState()==='notLoaded';`

type Request=Omit<SheetInput,'frame'>
type Pair<T>=Gate<{saved:T,reopened:T}> & {projectWritten:boolean|'unknown'}
type DrawingSession=DrawSession & Pick<SheetIO,'geometry'|'wire'|'label'>
export function drawVerified(goal:string,input:VerifiedDesign,provider:LlmProvider,outputDir:string,offline?:DrawSession){
  return drawProject({goal,design:input,provider},outputDir,offline)
}

export function drawModules(request:Request,outputDir:string,offline?:DrawingSession){
  return drawProject(request,outputDir,offline)
}

type Single={goal:string,design:VerifiedDesign,provider:LlmProvider}
function drawProject(request:Single,dir:string,io?:DrawSession):Promise<Pair<Readback>>
function drawProject(request:Request,dir:string,io?:DrawingSession):Promise<Pair<SavedSheets>>
/** The second session must independently read the same project without rewriting it. */
async function drawProject(request:Single|Request,outputDir:string,offline?:DrawingSession):Promise<Pair<Readback|SavedSheets>>{
  let stage='input',cleanup=false,dir=''
  let projectWritten:boolean|'unknown'=false
  const record=(name:string,data:unknown)=>{
    assert.equal(realpathSync(dir),dir)
    writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx',mode:0o600})
  }
  try{
    const verified=lockDesign(request.design),{plan,wiring}=verified.compiled
    const multi='modules' in request?structuredClone({...request,design:verified}):undefined
    if(multi){
      const refs=new Set(verified.library.keys()),ids=new Set<string>()
      for(const {id,refs:members} of multi.modules){
        assert(id.trim()&&!ids.has(id)&&members.length&&members.every(ref=>refs.delete(ref)))
        ids.add(id)
      }
      assert(!refs.size)
    }else assert('goal' in request&&request.goal.trim())
    dir=newDirectory(outputDir)
    record('input',{plan,wiring,library:[...verified.library],modules:multi?.modules})
    stage='session'
    const session=Session.create(dir),io=offline??desktop(),seen=new Set<string>()
    const bindings=new Map<string,InstanceBinding>()
    let projectId='',board:Board|undefined,sheet:SheetIntent|undefined,seq=0
    const ownedPages=new Set<string>()
    async function run(label:'saved'|'reopened',previous?:Readback|SavedSheets):Promise<Readback|SavedSheets>{
      stage=label+'/open'
      for(const row of await sessions(io))seen.add(row.sessionId)
      cleanup=true
      const sessionId=await io.open()
      assert(typeof sessionId==='string'&&sessionId.trim()&&!seen.has(sessionId))
      seen.add(sessionId)
      const read=(code:string)=>io.invoke(sessionId,code)
      let owner=()=>blank
      try{
        assert(await read(blank)===true&&await read(freshSessionProbe)==='ready'&&await read(blank)===true)
        if(label==='saved'){
          stage='create'
          record('intent-create',{sessionId})
          projectWritten='unknown'
          const p=await io.create(sessionId)
          assert(p.reused===false&&typeof p.projectId==='string'&&p.projectId.trim())
          projectId=p.projectId
          projectWritten=true
          record('created',{sessionId,projectId})
        }else{
          stage='reopen'
          const code=`const u=${JSON.stringify(projectId)};return await eda.dmt_Project.openProject(u)===true&&await eda.dmt_Project.waitForReady(u,20000)===true;`
          assert(await read(code)===true)
        }
        const projectGuard=`const p=await eda.dmt_Project.getCurrentProjectInfo();return (p?.uuid||p?.projectUuid)===${JSON.stringify(projectId)};`
        owner=()=>projectGuard
        assert(await read(owner())===true)
        stage=label+'/page'
        const actual=multi&&previous?board:await read(freshBoardProbe) as Board
        assert(actual?.pageUuid&&actual.schematicUuid&&actual.pageName&&actual.schematicName)
        board??=actual
        assert.equal(actual.schematicUuid,board.schematicUuid)
        assert.equal(actual.pageUuid,board.pageUuid)
        const {pageUuid}=board,ctx={sessionId,projectId,pageUuid}
        record(label+'-project',{...ctx,schematicUuid:board.schematicUuid})
        if(multi&&previous){
          assert('binding' in previous)
          assert(await read(activateSheet(previous.binding,pageUuid))===true)
        }else{
          assert(await read(`const u=${JSON.stringify(pageUuid)},boards=await eda.dmt_Board.getAllBoardsInfo();
            const s=boards?.length===1?boards[0].schematic:null;
            if(s?.uuid!==${JSON.stringify(board.schematicUuid)}||s.page?.length!==1||s.page[0].uuid!==u)return false;
            if(!await (async()=>{${projectGuard}})())return false;
            await eda.dmt_EditorControl.openDocument(u);
            return await eda.dmt_EditorControl.waitForDocumentReady(u,20000);`)===true)
        }
        if(multi){
          ownedPages.add(pageUuid)
          owner=()=>`if(!await (async()=>{${projectGuard}})())return false;
            const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();
            return ${JSON.stringify([...ownedPages])}.includes(doc?.uuid)&&(!doc.parentProjectUuid||doc.parentProjectUuid===${JSON.stringify(projectId)});`
          const states=new Map<string,object>()
          const place=async(page:SheetContext,args:Record<string,unknown>)=>{
            assert(!previous&&page.projectId===projectId&&page.sessionId===sessionId&&ownedPages.has(page.pageUuid))
            const state=states.get(page.pageUuid)??{...page,positions:[],placed:{}}
            states.set(page.pageUuid,state)
            session.state.design={eda:state}
            const result=await io.call('eda_place',args,session.context())
            session.save()
            if(!result.ok)record('place-failed',result)
            assert(result.ok)
            return result.data
          }
          const result=await runSheets(multi,{first:{...board,...ctx},read,place,stage:s=>{stage=s},
            geometry:offline?.geometry,wire:offline?.wire,label:offline?.label,
            onCreated:uuid=>ownedPages.add(uuid),record},previous as SavedSheets|undefined)
          if(!offline&&!previous)await new Promise(resolve=>setTimeout(resolve,8000))
          return result
        }
        assert('goal' in request)
        const {goal,provider}=request
        const guard=pageGuard(ctx)+'await guard();'
        owner=()=>guard+'return true;'
        const guarded=async(code:string)=>read(guard+code)
        assert(await read(owner())===true)
        if(label==='saved'){
          assert(await guarded(`return (await eda.sch_PrimitiveComponent.getAll('part')).length===0&&
            (await eda.sch_PrimitiveWire.getAll()).length===0;`)===true)
          session.state.design={eda:{...board,...ctx,positions:[],placed:{}}}
          const state=()=> (session.state.design as {eda:typeof ctx & {intent?:{sheet:SheetIntent,nets:PinNet[]}}}).eda
          await schematic(goal,plan,provider,async(action,tool,args)=>{
            stage=action
            const st=state()
            assert(st.sessionId===sessionId&&st.projectId===projectId&&st.pageUuid===pageUuid)
            record('intent-'+(++seq),{...ctx,action,tool,args})
            assert(await read(owner())===true)
            const result=await io.call(tool,args,session.context())
            record(seq+'-'+action,result)
            session.save()
            assert(result.ok)
            if(tool==='eda_place'){
              const ref=String(args.designator),d=verified.library.get(ref)
              const {componentId,frozen,instance}=result.data as InstanceBinding
              const binding={componentId,frozen,instance}
              assert(d&&instance&&!bindings.has(ref)&&verifyInstance(componentId,instance,d,binding))
              bindings.set(ref,structuredClone(binding))
            }
            return result.data as Record<string,unknown>
          },wiring,verified)
          stage='save'
          assert.deepEqual(state().intent?.nets,wiring.nets)
          sheet=structuredClone(state().intent?.sheet)
          assert(await guarded(`if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)return false;
            await guard();return await eda.sch_Document.save();`)===true)
        }
        stage=label+'/parts'
        const parts=await verifyPlaced(ctx,verified,read,bindings)
        record(label+'-parts',parts)
        stage=label+'/sheet'
        assert(sheet?.partCount===plan.parts.length&&sheet.expectedLabels.length&&sheet.expectedRoutes.length)
        const snapshot=await read(sheetProbe(projectId,pageUuid,true)) as Parameters<typeof auditSheet>[0]
        record(label+'-sheet',{sheet,snapshot})
        auditSheet(snapshot,sheet.area,sheet.partCount,sheet.expectedLabels,sheet.expectedRoutes)
        stage=label+'/netlist'
        const raw=await guarded(`const f=await eda.sch_ManufactureData.getNetlistFile('verify','Protel2');
          await guard();return await f.text();`)
        assert(typeof raw==='string'&&/^\s*PROTEL NETLIST 2\.0\b/i.test(raw))
        const nets=parseProtelNetlist(raw),expected=wiring.nets
        record(label+'-nets',nets)
        assert(nets.length===expected.length&&nets.every(n=>new Set(n.pins).size===n.pins.length))
        assert(!comparePinNets(expected,nets).length&&!comparePinNets(nets,expected).length)
        stage=label+'/erc'
        const issues=await guarded(`const rows=await eda.sch_Drc.check(true,false,true);await guard();return rows;`)
        record(label+'-erc',{issues})
        assert(Array.isArray(issues)&&issues.length===0)
        const receipt={...parts,sessionId,nets,erc:{errors:0,warnings:0}}
        record(label,receipt)
        if(!offline&&label==='saved')await new Promise(resolve=>setTimeout(resolve,8000))
        return receipt
      }finally{
        assert(await read(owner())===true)
        const closed=await io.close(sessionId) as {status?:string,sessionId?:string}
        assert(closed?.status==='closed'&&(closed.sessionId===undefined||closed.sessionId===sessionId))
        assert(!(await sessions(io)).some(s=>s.sessionId===sessionId&&s.status!=='closed'))
        cleanup=false
        record('closed-'+label,{projectId,sessionId})
      }
    }
    const saved=await run('saved'),reopened=await run('reopened',saved)
    record('pass',{projectId,...('summary' in saved?saved.summary:{parts:saved.parts.length,nets:saved.nets.length})})
    return {ok:true,value:{saved,reopened},warnings:[],projectWritten:true}
  }catch{
    if(dir)try{record('stopped',{stage,cleanup,projectWritten})}catch{}
    const path='/draw/'+stage
    const issue=cleanup?reject('CLEANUP_PENDING',path,'operator','无法确认独立窗口安全关闭，请核对会话后再继续'):
      stage==='input'?reject('INPUT_INVALID',path,'operator','请检查核准设计和仓外新目录'):
      reject('SCHEMATIC_UNVERIFIED',path,'operator','原理图过程或验收失败，请检查本机回执')
    return {...issue,projectWritten}
  }
}
