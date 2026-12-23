/** Only a fully verified, independently reopened template copy is eligible for drawing. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {readExternalJson} from '../src/agents/research/import-sources.ts'
import {verifyStackEvidence,type StackReading} from '../src/agents/research/pcb-stack-evidence.ts'
import {verifyStackSeed,type StackSeed} from '../src/agents/research/pcb-stack-seed.ts'
import {planStackChanges} from '../src/agents/research/pcb-stack-source.ts'
import {analyzeLayers} from '../src/lceda/pcb-layers.ts'
import {advanceStackTickets,applyStackChanges} from './pcb-stack-probe.ts'
import {prepareTemplate} from './pcb-stack-template.ts'

type Origin={coupon:{board:StackSeed['target'],name:string},factory:{input:StackSeed['input'],profileLine:number},
  summary:{sha256:string,bytes:number}}
type Reading=StackReading & {sourceSha256:string}
const unverified={deliverable:false,referenceContinuity:'UNVERIFIED',impedance:'UNVERIFIED',finishedBoard:'UNVERIFIED'}
const digest=(value:string)=>typeof value==='string'&&/^[a-f\d]{64}$/.test(value)
const sha=(text:string)=>createHash('sha256').update(text).digest('hex')

function directory(dir:string){
  const root=resolve(dir),rel=relative(resolve(import.meta.dirname,'..'),root)
  assert(!root.startsWith('\\\\')&&(isAbsolute(rel)||rel.startsWith('..'+sep))&&realpathSync(root)===root)
  const used=new Set<string>()
  function file(name:string){
    const path=join(root,name),s=lstatSync(path)
    assert(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=4*1024*1024&&realpathSync(path)===path)
    used.add(name);return path
  }
  function get(name:string){
    const path=file(name+'.json'),raw=readFileSync(path,'utf8')
    // Only full SDK reads exceed the shared metadata reader's 64 KiB ceiling.
    const value:unknown=/^(before|layers|saved|reopened|first|second|reading)$/.test(name)?JSON.parse(raw):readExternalJson(path)
    assert(JSON.stringify(value,null,2)===raw)
    return value
  }
  return {file,get,expect:(name:string,want:unknown)=>assert.deepEqual(get(name),want),
    has:(key:string)=>readdirSync(root).includes(key+'.json'),
    finish:(...extra:string[])=>assert.deepEqual(new Set(readdirSync(root)),new Set([...used,...extra]))}
}

function session(dir:ReturnType<typeof directory>,target:StackSeed['target'],key:'layers'|'saved'|'reopened'){
  const {projectId,pcbUuid}=target,reading=dir.get(key) as Reading,{sessionId,sourceSha256,stack,phys}=reading
  assert(digest(sourceSha256)&&typeof sessionId==='string'&&sessionId.trim()===sessionId&&sessionId)
  assert.deepEqual(reading,{projectId,pcbUuid,sessionId,sourceSha256,stack,phys})
  if(key!=='layers')dir.expect('intent-'+key,{projectId,sessionId})
  dir.expect('open-'+key,{...target,sessionId});dir.expect('closed-'+key,{projectId,sessionId})
  return reading
}

/** Reconcile the copy session only. loadStackCopy also reproduces the archive and checks the factory originals. */
export function readCopyReceipts(copyDir:string,{coupon,factory,summary}:Origin,prior:readonly string[]){
  const dir=directory(copyDir),{input,profileLine}=factory,{bytes,sha256}=summary
  dir.expect('factory',factory);dir.expect('template',summary)
  const {uuid:projectId,friendlyName:name,teamUuid:team}=dir.get('imported') as {uuid:string,friendlyName:string,teamUuid:string}
  const {projectId:sourceProjectId,pcbUuid,schematicUuid,pageUuid}=coupon.board,target={projectId,pcbUuid,schematicUuid,pageUuid}
  assert(projectId.toLowerCase()!==sourceProjectId.toLowerCase())
  const saved=session(dir,target,'saved'),reopened=session(dir,target,'reopened'),{sessionId}=saved
  assert(new Set([...prior,sessionId,reopened.sessionId]).size===prior.length+2)
  dir.expect('intent-import',{sourceProjectId,sourceName:coupon.name,sourceSha256:sha256,bytes,newProjectName:name,teamUuid:team,sessionId})
  dir.expect('imported',{uuid:projectId,friendlyName:name,teamUuid:team,sessionId,sha256})
  const {sourceSha256}=dir.get('before') as Reading;assert(digest(sourceSha256))
  dir.expect('before',{...saved,sourceSha256});dir.expect('intent-save',{projectId,pcbUuid,sessionId,sourceSha256})
  dir.expect('save',{saved:true})
  assert.deepEqual(saved.stack,reopened.stack);assert.deepEqual(saved.phys,reopened.phys)
  const copy={target,name,team,saved,reopened},verified=verifyStackSeed({input,...copy});assert(verified.ok)
  dir.expect('verification',{...verified,value:{...verified.value,profileLine}})
  dir.expect('summary',{profile:input.profile,imported:true,verified:true,...unverified});dir.finish()
  return copy
}

function sourceSessions(probeDir:string,exportDir:string,prepared:ReturnType<typeof prepareTemplate>){
  const dir=directory(probeDir),archive=directory(exportDir),twice=directory(join(probeDir,'read-twice'))
  const {coupon,input,documents,summary}=prepared,{sessionId:original,...target}=coupon.board,{projectId,pcbUuid}=target
  const layers=session(dir,target,'layers'),saved=session(dir,target,'saved'),reopened=session(dir,target,'reopened')
  assert(reopened.sessionId===original);assert.deepEqual(reopened,coupon.reading)
  dir.expect('factory',prepared.factory);dir.expect('intent-create',{name:coupon.name,sessionId:layers.sessionId})
  dir.expect('created',{projectId,sessionId:layers.sessionId});dir.expect('layers-set',{changed:true})
  dir.expect('intent-layers',{projectId,pcbUuid,sessionId:layers.sessionId,count:4})
  const {count,layers:table}=layers.stack
  assert(count===4&&layers.phys.length);assert.deepEqual(analyzeLayers({count,layers:table}).activeCopper,[1,2,15,16])
  for(const [key,{sessionId}] of Object.entries({layers,saved})){
    dir.expect('intent-save-'+key,{projectId,pcbUuid,sessionId});dir.expect('save-'+key,{saved:true})
  }
  // prepareTemplate already compares both documents, including every nonvolatile DOCHEAD field, to the export.
  const {sessionId:twiceId,source}=twice.get('second') as {sessionId:string,source:string}
  assert(sha(source)===summary.sourceSha256);twice.get('first');twice.get('intent');twice.get('closed');twice.finish()
  const before=dir.get('before') as Reading,plan=planStackChanges(input,before)
  assert(plan.ok&&digest(before.sourceSha256));assert.deepEqual(before,{...reopened,sourceSha256:before.sourceSha256,sessionId:saved.sessionId})
  const {advanceTickets,previewSha256}=dir.get('intent-physical') as {advanceTickets:boolean,previewSha256:string}
  assert(typeof advanceTickets==='boolean'&&digest(previewSha256))
  const approved=plan.value.changes,changes=advanceTickets?advanceStackTickets(source,approved):approved
  const patched=applyStackChanges(source,source,changes,pcbUuid);assert(patched)
  dir.expect('intent-physical',{projectId,pcbUuid,sessionId:saved.sessionId,advanceTickets,changes,beforeSha256:before.sourceSha256,
    previewSha256,afterBodySha256:sha(patched.slice(patched.search(/[\r\n]/)))})
  if(changes.length){
    const refreshed=Object.hasOwn(dir.get('physical-set') as object,'headerRefreshed')
    dir.expect('physical-set',{called:true,changed:true,...(refreshed?{headerRefreshed:true}:{})})
  }
  assert.deepEqual(saved.phys,before.phys.map(line=>approved.find(c=>c.before===line)?.after??line))
  const result=verifyStackEvidence(input,documents,target,saved,reopened)
  dir.expect('verification',result)
  // A reverted source coupon is useful only as a blank. Require the original failure to be reproducible.
  if(!result.ok){
    assert(result.issues.length&&result.issues.every(i=>i.path.startsWith('/reopened/')))
    dir.expect('stopped',{stage:'verify',cleanupPending:false})
  }
  dir.expect('summary',{profile:input.profile,verified:result.ok,...unverified,
    ...(result.ok?{sha256:result.value.receiptSha256}:{stage:'verify'})});dir.finish('read-twice')
  const {sessionId:exportId}=archive.get('reading') as StackReading
  archive.get('intent-export');archive.get('intent-reopen');archive.get('closed')
  const meta={bytes:lstatSync(archive.file('original.epro2')).size,sha256:summary.originalSha256}
  archive.expect('archive',meta)
  // An older ZIP reader stopped after the complete export. prepareTemplate reparses and CRC-checks the original.
  if(archive.has('stopped'))archive.expect('stopped',{stage:'zip',cleanupPending:false})
  else archive.expect('summary',{...meta,entries:4,imported:false,verified:false,deliverable:false})
  archive.finish()
  return [layers.sessionId,saved.sessionId,original,twiceId,exportId]
}

export function loadStackCopy(probeDir:string,exportDir:string,request:string,factoryDir:string,copyDir:string):StackSeed{
  try{
    const requested=readExternalJson(request),factory=directory(factoryDir)
    for(const name of ['public-factory.yml','impedance.html','capabilities.html','via-covering.html'])factory.file(name)
    const prepared=prepareTemplate(probeDir,exportDir,request,factoryDir),{input,documents}=prepared
    assert.deepEqual(requested,input)
    const prior=sourceSessions(probeDir,exportDir,prepared),copy=readCopyReceipts(copyDir,prepared,prior)
    assert(verifyStackEvidence(input,documents,copy.target,copy.saved,copy.reopened).ok)
    return {input,...copy}
  }catch{throw Error('STACK_COPY_RECEIPTS')}
}
