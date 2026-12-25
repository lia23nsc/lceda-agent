/** Experimental 4.1 PCB only. No components, copper, order submission or product-board writes. */
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,readFileSync,realpathSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {drawDirectory} from '../src/agents/research/draw.ts'
import {cliSession,type LibrarySession} from '../src/agents/research/library-session.ts'
import {verifyStackDocuments,verifyStackEvidence,type StackReading} from '../src/agents/research/pcb-stack-evidence.ts'
import {planStackChanges,prepareStackSource} from '../src/agents/research/pcb-stack-source.ts'
import {planStack,type StackInput} from '../src/agents/research/pcb-stack.ts'
import {projectWindow,receipts} from '../src/agents/research/project-window.ts'
import {parseRecords,TicketClock} from '../src/lib/eprj3/record.ts'
import {analyzeLayers,READ_LAYERS_JS,type LayerReadback} from '../src/lceda/pcb-layers.ts'
import {ensureProject} from '../src/lceda/workflow.ts'
import {freshBoardProbe} from '../src/tools/eda.ts'
import {projectGuard,trialLayers} from './pcb-layer-probe.ts'

const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
export function stackShape(input:StackInput){
  const planned=planStack(input);assert(planned.ok)
  const ids=planned.value.copper.map(c=>c.layerId),n=ids.length
  const media=planned.value.dielectrics.map((_,i)=>361+i)
  const middle=[361,...ids.slice(1,-1).flatMap((id,i)=>[id,media[i+1]])]
  return {n,ids,active:[...ids].sort((a,b)=>a-b),media,middle,physical:[3,7,5,1,...middle,2,6,8,4]}
}

export function readFactory(request:string,directory:string){
  const repo=realpathSync(resolve(import.meta.dirname,'..'))
  const external=(path:string)=>{
    const file=realpathSync(path),rel=relative(repo,file)
    assert(isAbsolute(rel)||rel.startsWith('..'+sep))
    return readFileSync(file)
  }
  const raw=external(request),input:StackInput=JSON.parse(raw.toString('utf8').replace(/^\uFEFF/,''))
  const documents=new Map<string,Buffer>()
  for(const name of ['public-factory.yml','impedance.html','capabilities.html','via-covering.html']){
    const bytes=external(join(directory,name));documents.set(sha(bytes),bytes)
  }
  const checked=verifyStackDocuments(input,documents)
  assert(checked.ok)
  return {input,documents,factory:{input,requestSha256:sha(raw),...checked.value,warnings:checked.warnings}}
}

export type StackSession=LibrarySession & {
  create:(id:string,name:string)=>Promise<{projectId:string,reused:boolean}>,settle:()=>Promise<void>
}
type Board={pcbUuid:string,schematicUuid:string,pageUuid:string}
type Label='layers'|'saved'|'reopened'

// 4.1 getDocumentSource omits ticket on DOCHEAD only. Keep the original bytes intact for the editor.
export function checkStackDocument(source:string,pcbUuid:string,stage:(step:string)=>void){
  stage('dochead')
  const [first,...rest]=source.split(/\r?\n/)
  assert(first.endsWith('|'))
  const i=first.indexOf('||'),head=JSON.parse(first.slice(0,i)),doc=JSON.parse(first.slice(i+2,-1))
  assert(first===`${JSON.stringify(head)}||${JSON.stringify(doc)}|`&&head.type==='DOCHEAD'&&
    (Object.keys(head).length===1||Object.keys(head).length===2&&Number.isSafeInteger(head.ticket)))
  assert(doc?.docType==='PCB'&&doc.uuid===pcbUuid&&pcbUuid.trim()&&typeof doc.client==='string'&&doc.client.trim()&&
    typeof doc.version==='string'&&doc.version.trim()&&Number.isSafeInteger(doc.updateTime))
  stage('records')
  assert(!parseRecords(rest.join('\n')).some(r=>r.head.type==='DOCHEAD'))
}

// Runs in the editor too. 4.1 generates a fresh DOCHEAD on each read of the same document.
export function applyStackChanges(current:string,reviewed:string,changes:{before:string,after:string}[],pcbUuid:string){
  try{
    if(current!==reviewed){
      const header=(text:string)=>{
        const end=text.search(/[\r\n]/),first=text.slice(0,end),split=first.indexOf('||')+2
        const doc=JSON.parse(first.slice(split,-1))
        if(end<0||split<2||doc.docType!=='PCB'||doc.uuid!==pcbUuid||typeof doc.client!=='string'||
          !/^[a-f0-9]{16}$/.test(doc.client)||!Number.isSafeInteger(doc.updateTime)||doc.version!==String(doc.updateTime))throw Error()
        return {prefix:first.slice(0,split),doc,body:text.slice(end)}
      }
      const a=header(reviewed),{doc}=header(current)
      if(doc.updateTime<=a.doc.updateTime)return null
      const fresh={...a.doc,client:doc.client,updateTime:doc.updateTime,version:doc.version}
      if(current!==a.prefix+JSON.stringify(fresh)+'|'+a.body)return null
    }
    let next=0
    const patched=current.replace(/[^\r\n]+/g,line=>line===changes[next]?.before?changes[next++].after:line)
    return next===changes.length?patched:null
  }catch{return null}
}

// Isolated coupon experiment. Preserve all other bytes of the approved record replacements.
export function advanceStackTickets(source:string,changes:{layerId:number,before:string,after:string}[]){
  const clock=new TicketClock(),seen=new Set<number>()
  for(const line of source.split(/\r?\n/)){
    if(!line)continue
    const raw=line.slice(0,line.indexOf('||')),head=JSON.parse(raw)
    assert(JSON.stringify(head)===raw)
    if(head.type==='DOCHEAD'&&head.ticket===undefined)continue
    assert(Number.isSafeInteger(head.ticket)&&head.ticket>=0&&!seen.has(head.ticket))
    seen.add(head.ticket);clock.observe(head.ticket)
  }
  assert(Number.isSafeInteger(clock.peek()+changes.length))
  return changes.map(change=>{
    const {before,after,layerId}=change,i=after.indexOf('||'),head=JSON.parse(after.slice(0,i))
    assert(head.type==='LAYER_PHYS'&&before.startsWith(after.slice(0,i+2)))
    assert.deepEqual(JSON.parse(head.id),['LAYER_PHYS',layerId])
    return {...change,after:JSON.stringify({...head,ticket:clock.next()})+after.slice(i)}
  })
}

type RecordReceipt=ReturnType<typeof receipts>
async function capture(input:StackInput,io:StackSession,record:RecordReceipt,advanceTickets:boolean,twice?:RecordReceipt){
  const {n,active:enabled,physical}=stackShape(input)
  assert(twice?n===6||n===8:n===4)
  const seen=new Set<string>(),name='stack-probe-'+randomUUID().slice(0,12)
  let projectId='',board:Board|undefined,stage='',cleanupPending=false
  async function run(label:Label){
    stage=label+'/open'
    let active=''
    return projectWindow(io,seen,pending=>{
      cleanupPending=pending
      if(!pending)record('closed-'+label,{projectId,sessionId:active})
      if(!pending&&label==='reopened')twice?.('closed',{projectId,sessionId:active})
    },async({read,sessionId,bind,reopen,watch})=>{
      active=sessionId
      if(label==='layers'){
        stage='create';record('intent-create',{sessionId,name})
        const created=await io.create(sessionId,name)
        assert(created.reused===false&&created.projectId?.trim())
        projectId=created.projectId;record('created',{projectId,sessionId})
        await bind(projectId)
      }else{
        stage=label+'/reopen';record('intent-'+label,{projectId,sessionId})
        await reopen(projectId)
      }
      stage=label+'/board'
      const {pcbUuid,schematicUuid,pageUuid}=await read(freshBoardProbe) as Board
      assert(pcbUuid?.trim()&&schematicUuid?.trim()&&pageUuid?.trim())
      board??={pcbUuid,schematicUuid,pageUuid}
      assert.deepEqual({pcbUuid,schematicUuid,pageUuid},board)
      const target={projectId,pcbUuid,sessionId}
      record('open-'+label,{...target,schematicUuid,pageUuid})
      const scope=`${projectGuard(projectId,pcbUuid)}
        const pcb=${JSON.stringify(pcbUuid)},check=async()=>{
          const b=await eda.dmt_Board.getAllBoardsInfo(),s=b?.[0]?.schematic;
          const p=await eda.dmt_Project.getCurrentProjectInfo();
          if((p?.uuid||p?.projectUuid)!==${JSON.stringify(projectId)}||![p.name,p.friendlyName].some(n=>
            typeof n==='string'&&n.replace(/ ?-[2-6]$/,'')===${JSON.stringify(name)})||
            b?.length!==1||b[0].pcb?.uuid!==pcb||s?.uuid!==${JSON.stringify(schematicUuid)}||
            s.page?.length!==1||s.page[0].uuid!==${JSON.stringify(pageUuid)})throw Error('IDENTITY');
        };await check();`
      stage=label+'/activate'
      assert(await read(scope+`await eda.dmt_EditorControl.openDocument(pcb);
        if(await eda.dmt_EditorControl.waitForDocumentReady(pcb,20000)!==true)return false;
        await guard();return true;`)===true)
      watch(()=>projectGuard(projectId,pcbUuid)+'await guard();return true;')
      const empty=scope+`await guard();
        for(const k of ['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad','String','Object','Image','Dimension','Attribute']){
          const items=await eda['pcb_Primitive'+k].getAll();if(!Array.isArray(items)||items.length)throw Error('OCCUPIED');
        }await check();await guard();`
      const observe=async(key:string,pair?:'first'|'second')=>{
        const section=label===key?label:label+'/'+key
        stage=section+'/read'
        const {source,stack}=await read(empty+`const source=await eda.sys_FileManager.getDocumentSource();
          const stack=${READ_LAYERS_JS};await check();await guard();return {source,stack};`) as {source:string,stack:LayerReadback}
        const phys=source.split(/\r?\n/).filter(line=>line.includes('LAYER_PHYS'))
        const reading:StackReading & {sourceSha256:string}={...target,phys,stack,sourceSha256:sha(source)}
        if(pair)twice!(pair,{...target,phys,stack,source})
        if(pair!=='second')record(key,reading)
        checkStackDocument(source,pcbUuid,step=>{stage=section+'/'+step})
        return {reading,source}
      }
      if(label==='layers'){
        stage='layers/set';record('intent-layers',{...target,count:n})
        const changed=await read(empty+`const count=await eda.pcb_Layer.getTheNumberOfCopperLayers();
          await guard();return count===${n}||count===2&&await eda.pcb_Layer.setTheNumberOfCopperLayers(${n});`)
        record('layers-set',{changed});assert(changed===true)
      }else if(label==='saved'){
        const {reading,source}=await observe('before')
        stage='physical/order';trialLayers(reading.stack,4)
        stage='physical/prepare'
        const plan=prepareStackSource(input,reading,source)
        if(!plan.ok){record('issues',plan.issues);throw Error('STACK_SOURCE')}
        const {changes:approved}=plan.value
        assert(applyStackChanges(source,source,approved,pcbUuid)===plan.value.source)
        stage='physical/tickets'
        const changes=advanceTickets?advanceStackTickets(source,approved):approved
        const patched=applyStackChanges(source,source,changes,pcbUuid);assert(patched)
        record('intent-physical',{...target,advanceTickets,changes,beforeSha256:sha(source),previewSha256:sha(patched),
          afterBodySha256:sha(patched.slice(patched.search(/[\r\n]/)))})
        if(changes.length){
          stage='physical/write'
          const receipt=await read(empty+`const current=await eda.sys_FileManager.getDocumentSource(),reviewed=${JSON.stringify(source)};
            const patched=(${applyStackChanges.toString()})(current,reviewed,${JSON.stringify(changes)},pcb);
            if(!patched)return {called:false,changed:false};
            await check();await guard();return {called:true,...(current!==reviewed?{headerRefreshed:true}:{}),
              changed:await eda.sys_FileManager.setDocumentSource(patched)};`) as {called:boolean,changed:boolean}
          record('physical-set',receipt)
          if(receipt?.called===false)stage='physical/source-changed'
          else if(receipt?.changed===false)stage='physical/rejected'
          assert(receipt?.called===true&&receipt.changed===true)
        }
      }
      if(label!=='reopened'){
        stage=label+'/save';record('intent-save-'+label,target)
        const saved=await read(empty+'return await eda.pcb_Document.save();')
        record('save-'+label,{saved});assert(saved===true)
        await io.settle()
      }
      const pair=label==='reopened'?twice:undefined
      pair?.('intent',target)
      const {reading,source}=await observe(label,pair?'first':undefined)
      if(label==='layers'){
        // The 4.1 editor may still expose the old two-layer physical table until the first reopen.
        const {count,layers}=reading.stack
        stage='layers/active'
        assert(count===n);assert.deepEqual(analyzeLayers({count,layers}).activeCopper,enabled)
      }else if(pair){
        stage='reopened/order'
        assert(reading.phys.length===physical.length&&planStackChanges(input,reading).ok)
        const other=await observe('again','second')
        stage='reopened/compare'
        assert.deepEqual(other.reading.stack,reading.stack)
        assert(applyStackChanges(other.source,source,[],pcbUuid)===other.source)
      }
      stage=label+'/close'
      return reading
    })
  }
  try{
    const layers=await run('layers'),saved=twice?undefined:await run('saved'),reopened=await run('reopened')
    return {target:{projectId,pcbUuid:layers.pcbUuid},layers,saved,reopened}
  }catch{
    record('stopped',{stage,cleanupPending})
    throw Error(`stack probe stopped at ${stage}, cleanupPending=${cleanupPending}`)
  }
}

/** Legacy physical write experiment is restricted to the original four-layer profile. */
export async function captureStack(input:StackInput,io:StackSession,record:RecordReceipt,advanceTickets=false){
  const {target,saved,reopened}=await capture(input,io,record,advanceTickets)
  assert(saved);return {target,saved,reopened}
}

/** Six/eight layer coupons: only set the layer count. Never attempt a live physical table replacement. */
export async function captureBlank(input:StackInput,io:StackSession,record:RecordReceipt,twice:RecordReceipt){
  assert(typeof twice==='function')
  const {layers,reopened}=await capture(input,io,record,false,twice)
  record('summary',{profile:input.profile,mode:'count-only',verified:false,deliverable:false})
  return [layers.sessionId,reopened.sessionId]
}

export function stackSession():StackSession{
  return {...cliSession(),create:(id,name)=>ensureProject(id,name,{cliPath:process.env.LCEDA_CLI}),settle:()=>delay(8000)}
}

async function main([output,request,directory,option,...rest]:string[]){
  assert(output&&request&&directory&&!rest.length&&(option===undefined||option==='--advance-tickets'))
  const dir=drawDirectory(output);assert(dir.ok)
  const {input,documents,factory}=readFactory(request,directory)
  mkdirSync(dir.value,{mode:0o700})
  const record=receipts(dir.value)
  record('factory',factory)
  const {target,saved,reopened}=await captureStack(input,stackSession(),record,option==='--advance-tickets')
  const result=verifyStackEvidence(input,documents,target,saved,reopened)
  record('verification',result)
  const summary={profile:input.profile,verified:result.ok,deliverable:false,referenceContinuity:'UNVERIFIED',
    impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED',...(result.ok?{sha256:result.value.receiptSha256}:{stage:'verify'})}
  if(!result.ok){record('stopped',{stage:'verify',cleanupPending:false});process.exitCode=2}
  record('summary',summary);console.log(JSON.stringify(summary))
}

if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
  await main(process.argv.slice(2)).catch(error=>{
    console.error(String(error?.message).startsWith('stack probe stopped at ')?error.message:
      '试片未通过，请检查仓外新目录、四层配置、板厂原文件及 CLI。用法 node scripts/pcb-stack-probe.ts <新目录> <配置 JSON> <资料目录> [--advance-tickets]')
    process.exitCode=1
  })
}
