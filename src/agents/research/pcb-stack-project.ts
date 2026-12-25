import assert from 'node:assert/strict'
import {lstatSync,mkdirSync,readdirSync,readFileSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {drawDirectory} from './draw.ts'
import {exact,reject,type Gate} from './fact.ts'
import {cliSession,type LibrarySession} from './library-session.ts'
import {readPlacedPcb,verifyPlacedBoard,type PlacedBoard} from './pcb-place-run.ts'
import {verifyPlacement} from './pcb-placement.ts'
import {verifyStackReadings,type StackReading} from './pcb-stack-evidence.ts'
import {exportStackFabrication,verifyStackFabrication,type StackFabrication} from './pcb-stack-fab-run.ts'
import {ownedIds} from './pcb-route-run.ts'
import {bindStackCopper,inspectStackPour,planeIntent,routeFailure,routeRequest} from './pcb-stack-route-evidence.ts'
import {planStackRoutes} from './pcb-stack-route-plan.ts'
import {verifyStackReturn} from './pcb-stack-return.ts'
import type {RetentionSnapshot} from './pcb-stack-retention.ts'
import {routeStackPcb,type RoutedSample,type StackRoutedBoard,type StackRouteOptions} from './pcb-stack-route-run.ts'
import {checkStackReading} from './pcb-stack-seed.ts'
import {checkPcbStack,type PcbTarget} from './pcb-transfer.ts'
import {projectWindow,receipts} from './project-window.ts'

function receipt(dir:string,name:string){
  const path=join(dir,name+'.json'),s=lstatSync(path)
  assert(s.isFile()&&s.nlink===1&&s.size<=16*1024*1024&&realpathSync(path)===path)
  const raw=readFileSync(path,'utf8'),value=JSON.parse(raw)
  // Only the two local writers' encodings. Do not let a duplicate JSON field replace a failed check.
  assert(raw===JSON.stringify(value)||raw===JSON.stringify(value,null,2))
  return value
}
const disk=(value:unknown)=>JSON.parse(JSON.stringify(value))

// Match the same tolerances used by readPlacedPcb for the SDK's saved and reopened origins.
function samePlacement(target:PcbTarget,previous:PlacedBoard,placed:PlacedBoard){
  const {request}=placed,{design,modules}=target.input,snapshot=structuredClone(previous.placement.snapshot)
  const result=verifyPlacement({...request,design,modules,stack:target.stack},snapshot)
  assert(result.ok);assert.deepEqual(disk(result.value),previous.placement)
  for(const [i,p] of snapshot.parts.entries()){
    const actual=placed.placement.snapshot.parts[i]
    for(const key of ['x','y'] as const){assert(Math.abs(p[key]-actual[key])<=1e-6);p[key]=actual[key]}
    for(const key of ['minX','maxX','minY','maxY'] as const){
      assert(Math.abs(p.bbox[key]-actual.bbox[key])<=1e-6);p.bbox[key]=actual.bbox[key]
    }
  }
  assert.deepEqual({...previous,placement:{...previous.placement,snapshot,thermal:placed.placement.thermal}},disk(placed))
}

function layout(dir:string,target:PcbTarget,placed:PlacedBoard){
  const seed=checkPcbStack(target);assert(seed)
  assert(!lstatSync(join(dir,'pcb-stopped.json'),{throwIfNoEntry:false}))
  const {projectId,schematicUuid,pcbUuid}=seed.target,{compiled,library}=target.input.design
  const {snapshot,...mechanical}=placed.request,get=(name:string)=>receipt(dir,name)
  assert.deepEqual(get('pcb-source'),disk({...target,input:{...target.input,design:{compiled:{...compiled,
    mapping:[...compiled.mapping]},library:[...library]}},...mechanical}))
  assert.deepEqual(get('intent-pcb-import'),{projectId,schematicUuid,pcbUuid})
  assert.deepEqual(get('pcb-verified'),disk(snapshot))
  assert.deepEqual(get('intent-pcb-save'),{projectId,pcbUuid,outlineId:placed.outline.id})
  assert.deepEqual(get('pcb-saved'),{ok:true});assert.deepEqual(get('pcb-pass'),disk(placed))
  const saved=get('pcb-placement') as PlacedBoard
  const {wiring}=compiled,nets=new Map(wiring.nets.flatMap(n=>n.pins.map(p=>[p,n.name] as const)))
  for(const pin of wiring.unused)nets.set(pin,'')
  const moved=verifyPlacedBoard(target,placed.request,{ids:new Map(Object.entries(target.uniqueIds)),nets},get('pcb-moved'))
  samePlacement(target,disk(moved),saved);samePlacement(target,saved,placed)
  const seen=new Set([seed.saved.sessionId,seed.reopened.sessionId])
  const readings=['saved','reopened'].map(label=>{
    const reading=get('pcb-stack-'+label) as StackReading,{sessionId}=reading
    assert(!seen.has(sessionId));seen.add(sessionId)
    assert.deepEqual(get('open-'+label),{sessionId,projectId,pcbUuid})
    assert.deepEqual(get('closed-'+label),{sessionId,projectId})
    assert.deepEqual(checkStackReading(seed,sessionId,reading),reading)
    assert.deepEqual([...reading.phys].sort(),[...seed.reopened.phys].sort())
    return reading
  })
  const verified=verifyStackReadings(seed.input,seed.target,readings[0],readings[1])
  assert(verified.ok);assert.deepEqual(get('pcb-stack-verified'),disk(verified.value))
  return {seen,layoutSha256:verified.value.receiptSha256}
}

function laterWrites(dir:string){
  return readdirSync(dir).some(n=>/^(?:(?:intent-)?stack-save|stack-route-(?:verified|reopened)|stack-finish-pass|(?:open-|closed-)?stack-export|(?:intent-)?pcb-fabrication)/i.test(n))
}

// An old projection failure is recoverable only if its original fill now passes the full check.
function retained(dir:string,target:PcbTarget,placed:PlacedBoard,options:StackRouteOptions,layoutSha256:string,seen:Set<string>){
  const get=(name:string)=>receipt(dir,name),{projectId,pcbUuid}=target.stack!.target
  assert(!laterWrites(dir))
  assert.deepEqual(get('intent-stack-finish'),{projectId,pcbUuid,options,layoutSha256})
  const {sessionId}=get('open-stack-route');assert(!seen.has(sessionId));seen.add(sessionId)
  assert.deepEqual(get('open-stack-route'),{projectId,pcbUuid,sessionId});assert.deepEqual(get('closed-stack-route'),{projectId,sessionId})
  assert.deepEqual(get('stack-placement-reopened'),disk(placed))
  const made:RoutedSample=get('stack-routed'),poured=get('stack-poured'),{stage,cleanup,issues}=get('stack-finish-stopped')
  assert(cleanup===false&&issues.length===1&&issues[0].level==='block'&&issues[0].code==='STACK_RETURN_UNVERIFIED'&&issues[0].path===stage)
  const {plan,input}=routeRequest(target,placed,options),candidate=planStackRoutes(plan,input);assert(candidate.ok)
  const expected=candidate.value,{before,reading}=get('intent-stack-route')
  assert.deepEqual(get('intent-stack-route'),disk({reading,plan,input,expected,before}))
  for(const sample of [before,made,poured])assert.deepEqual(checkStackReading(target.stack!,sessionId,sample.physical),reading)
  const {board,observation:{heat}}=made.data
  assert.deepEqual(before.data,{board,copper:{lines:[],vias:[]},observation:{heat,pours:[],regions:[],poured:[]}})
  assert.deepEqual(made.data.observation,before.data.observation)
  assert.deepEqual(poured.data.board,board);assert.deepEqual(poured.data.copper,made.data.copper)
  assert.deepEqual(poured.data.observation.heat,heat);assert.deepEqual(poured.rebuilt,poured.data.observation.poured)
  const copper=bindStackCopper(placed,expected,made.data,made.ids)
  const owned=[...ownedIds(placed),...[...copper.lines,...copper.vias,...copper.stitches].map(p=>p.id)]
  assert.deepEqual(get('intent-stack-pour'),{reading,intent:planeIntent(plan,input),owned})
  const lineIds=copper.lines.map(l=>l.id)
  assert(lineIds.some(id=>stage==='/stack/return/projection/'+id))
  assert(exact(made.ids,'lineIds,viaIds,stitchIds')&&exact(poured.ids,'regionIds,pourIds'))
  const ids={...made.ids,...poured.ids,lineIds}
  const observed=inspectStackPour(plan,input,placed,expected,poured.data,ids)
  const report=verifyStackReturn(plan,input,observed);assert(report.ok)
  const snapshot:RetentionSnapshot={plan,target:target.stack!.target,binding:target.binding,placed,options,reading,data:poured.data,ids}
  return {made,snapshot,report:report.value,ids,verification:report}
}

function entries<V>(rows:unknown){
  assert(Array.isArray(rows))
  const map=new Map<string,V>()
  for(const pair of rows){
    assert(Array.isArray(pair)&&pair.length===2)
    const [id,value]=pair
    assert(typeof id==='string'&&id&&id.trim()===id&&!map.has(id))
    assert(value&&typeof value==='object'&&!Array.isArray(value))
    map.set(id,value)
  }
  return map
}

/** The independently verified copy determines the project. Disk records cannot select a new target. */
export function loadStackInterruption(path:string,seed:NonNullable<PcbTarget['stack']>):Gate<{
  target:PcbTarget,seen:Set<string>,snapshot:RetentionSnapshot,report:ReturnType<typeof retained>['verification']
}>{
  let stage='/stack/replay/source'
  try{
    const dir=resolve(path),get=(key:string)=>receipt(dir,key)
    assert(path.trim()&&realpathSync(dir)===dir&&drawDirectory(join(dir,'build')).ok)
    if(laterWrites(dir)||readdirSync(dir).some(n=>/^recovery-/i.test(n)))
      return reject('WRITE_UNCERTAIN',stage,'operator','存在保存、导出或恢复记录，禁止重放')
    const source=get('pcb-source')
    assert(exact(source,'input,plan,binding,pcbUuid,uniqueIds,stack,board,ports,sides'))
    assert.deepEqual(source.stack,seed)
    const {input,plan,binding,pcbUuid,uniqueIds}=get('pcb-source')
    const {design}=input
    assert(exact(design,'compiled,library'))
    const {compiled,library}=input.design
    const target:PcbTarget={input:{...input,design:{compiled:{...compiled,mapping:entries(compiled.mapping)},
      library:entries(library)}},plan,binding,pcbUuid,uniqueIds,stack:seed}
    stage='/stack/replay/layout'
    const placed:PlacedBoard=get('pcb-pass'),{seen,layoutSha256}=layout(dir,target,placed)
    stage='/stack/replay/route'
    const {snapshot,verification:report}=retained(dir,target,placed,get('intent-stack-finish').options,layoutSha256,seen)
    return {ok:true,value:{target,seen,snapshot,report},warnings:[]}
  }catch{return reject('REPLAY_MISMATCH',stage,'operator','工程来源、布局或中断回执不一致，禁止写入')}
}

export function finishStackPcb(target:PcbTarget,placed:PlacedBoard,policy:StackRouteOptions,path:string,offline?:LibrarySession){
  return finish(target,placed,policy,path,false,offline)
}

type Inspection={classification:'RETAINED'|'POUR_ONLY',sessionId:string}
export function recoverStackPours(target:PcbTarget,placed:PlacedBoard,policy:StackRouteOptions,path:string,offline?:LibrarySession,inspection?:Inspection){
  return finish(target,placed,policy,path,true,offline,inspection)
}

/** Continue only a completed placement. An intent survives every failure, including an unknown close. */
async function finish(original:PcbTarget,previous:PlacedBoard,policy:StackRouteOptions,path:string,
  recover:boolean,offline?:LibrarySession,inspection?:Inspection):Promise<Gate<{routed:StackRoutedBoard,fabrication:StackFabrication}>>{
  let stage='/stack/finish/layout',cleanup=false,owned=false,dir=''
  function stop(failure:Gate<never>){
    if(owned&&!failure.ok)try{receipts(dir)('stack-finish-stopped',{stage,cleanup,issues:failure.issues})}catch{}
    return failure
  }
  try{
    const {target,placed,options,inspected}=structuredClone({target:original,placed:previous,options:policy,inspected:inspection})
    const root=resolve(path)
    dir=recover?join(root,'recovery-01'):root
    assert(path.trim()&&drawDirectory(join(root,'build')).ok)
    const {seen,layoutSha256}=layout(root,target,placed),{binding,pcbUuid}=target,{projectId}=binding
    stage='/stack/finish/options'
    routeRequest(target,placed,options)
    let previousCopper:ReturnType<typeof retained>|undefined
    if(recover){
      assert(drawDirectory(dir).ok)
      previousCopper=retained(root,target,placed,options,layoutSha256,seen)
      if(inspected){
        const {sessionId,classification}=inspected
        assert(exact(inspected,'sessionId,classification')&&typeof sessionId==='string'&&sessionId&&sessionId.trim()===sessionId)
        assert(!seen.has(sessionId)&&(classification==='POUR_ONLY'||classification==='RETAINED'))
        seen.add(sessionId)
      }
      mkdirSync(dir,{mode:0o700})
    }else assert(!readdirSync(root).some(name=>/^(?:(?:intent-|open-|closed-)?stack-|(?:intent-)?pcb-fabrication|recovery-)/i.test(name)))
    const record=receipts(dir),allowed=[pcbUuid,...binding.pages.map(p=>p.pageUuid)]
    stage='/stack/finish/intent'
    record('intent-stack-finish',{projectId,pcbUuid,layoutSha256,options});owned=true
    const io=offline??cliSession({timeoutMs:120000})
    stage='/stack/finish/closed'
    const rows=await io.list();assert(Array.isArray(rows))
    cleanup=rows.some(s=>seen.has(s?.sessionId)&&s.status!=='closed')
    assert(!cleanup)
    async function run<T>(label:string,work:(sessionId:string,read:(code:string)=>Promise<unknown>)=>Promise<Gate<T>>){
      stage='/stack/finish/'+label+'/open'
      let active=''
      const result=await projectWindow(io,seen,pending=>{
        cleanup=pending
        if(!pending)record('closed-'+label,{projectId,sessionId:active})
      },async({sessionId,reopen,watch,read})=>{
        active=sessionId
        const guard=await reopen(projectId)
        watch(()=>`if(!await (async()=>{${guard}})())return false;
          const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
          return !d||(${JSON.stringify(allowed)}.includes(d.uuid)&&(!d.parentProjectUuid||d.parentProjectUuid===${JSON.stringify(projectId)}));`)
        record('open-'+label,{projectId,pcbUuid,sessionId})
        const result=await work(sessionId,read)
        stage='/stack/finish/'+label+'/close'
        return result
      })
      assert.deepEqual(receipt(dir,'open-'+label),{projectId,pcbUuid,sessionId:active})
      assert.deepEqual(receipt(dir,'closed-'+label),{projectId,sessionId:active})
      return result
    }
    const saved=await run<StackRoutedBoard>('stack-route',async(sessionId,read)=>{
      stage='/stack/finish/placement'
      const actual=previousCopper?{ok:true as const,value:placed}:await readPlacedPcb(target,placed,read);if(!actual.ok)return actual
      const check=layout(root,target,placed);assert.equal(check.layoutSha256,layoutSha256)
      if(previousCopper)assert.deepEqual(retained(root,target,placed,options,layoutSha256,check.seen),previousCopper)
      record('stack-placement-reopened',actual.value)
      stage='/stack/finish/route'
      const prior=previousCopper&&{...previousCopper,classification:inspected?.classification}
      const result=await routeStackPcb(target,actual.value,options,{sessionId,read,record},previousCopper?.made,prior)
      if(!offline&&result.ok)await new Promise(resolve=>setTimeout(resolve,8000))
      return result
    })
    if(!saved.ok){stage=saved.issues[0].path;return stop(saved)}
    const routed=saved.value
    stage='/stack/finish/saved'
    assert.deepEqual(receipt(dir,'stack-route-verified'),disk(routed))
    assert.deepEqual(routed.signalEvidence,options.signalEvidence)
    let reopened:StackRoutedBoard|undefined
    const exported=await run<StackFabrication>('stack-export',async(sessionId,read)=>{
      stage='/stack/finish/export'
      return exportStackFabrication(target,routed,dir,{read,sessionId,record,onReopened:board=>{
        assert.deepEqual(receipt(dir,'stack-route-reopened'),disk(board));reopened=board
      }})
    })
    if(!exported.ok){stage=exported.issues[0].path;return stop(exported)}
    stage='/stack/finish/disk'
    assert(reopened);assert.deepEqual(reopened.reading,exported.value.reopened)
    assert.deepEqual(reopened.signalEvidence,options.signalEvidence)
    assert.deepEqual(receipt(dir,'stack-route-reopened'),disk(reopened))
    assert.deepEqual(receipt(dir,'stack-route-verified'),disk(routed))
    assert.deepEqual(receipt(dir,'pcb-fabrication'),disk(exported.value))
    const checked=await verifyStackFabrication(target,routed,dir,exported.value)
    if(!checked.ok)return stop(checked)
    const fabrication=checked.value
    record('stack-finish-pass',{layoutSha256,fabrication})
    return {ok:true,value:{routed,fabrication},warnings:[...saved.warnings,...exported.warnings]}
  }catch(e){
    return stop(routeFailure(e)??(cleanup?reject('CLEANUP_PENDING',stage,'operator','未确认多层工程窗口已安全关闭，请先核对会话'):
      reject('STACK_PCB_UNVERIFIED',stage,'operator','无法核实多层整板回执，请检查当前阶段，禁止重放写入'))
    )
  }
}
