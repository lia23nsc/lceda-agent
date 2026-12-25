import assert from 'node:assert/strict'
import {exact,reject,type Gate} from './fact.ts'
import type {LibrarySession} from './library-session.ts'
import {readSingleEnded,pairFailure} from './pcb-differential.ts'
import {verifyPlacedBoard} from './pcb-place-run.ts'
import {boundaries} from './pcb-pour.ts'
import {pourMeasure} from './pcb-pour-run.ts'
import {planeIntent,planeNets,routeRequest} from './pcb-stack-route-evidence.ts'
import {planStackRoutes} from './pcb-stack-route-plan.ts'
import {checkStackReading} from './pcb-stack-seed.ts'
import type {PhysicalReading} from './pcb-stack-source.ts'
import {pcbScope,pcbSource,type PcbTarget} from './pcb-transfer.ts'
import {projectWindow} from './project-window.ts'
import {routeCoordinate} from './pcb-route-check.ts'
import {bindLines} from './pcb-route-run.ts'
import type {StackReading} from './pcb-stack-evidence.ts'
import type {PourIds,RouteIds,StackData,StackRoutedBoard,StackRouteOptions} from './pcb-stack-route-evidence.ts'
import type {StackSeed} from './pcb-stack-seed.ts'
import type {SheetBinding} from './sheet-readback.ts'

export type RetentionSnapshot=Pick<StackRoutedBoard,'plan'|'placed'> & {
  target:StackSeed['target'],binding:SheetBinding,options:StackRouteOptions,reading:StackReading,
  data:StackData,ids:RouteIds & Partial<PourIds>
}

function normalizedLine(l:StackData['copper']['lines'][number]){
  return {...l,x1:routeCoordinate(l.x1),y1:routeCoordinate(l.y1),x2:routeCoordinate(l.x2),y2:routeCoordinate(l.y2)}
}
const holes=(data:StackData)=>data.copper.vias.map(v=>({...v,x:routeCoordinate(v.x),y:routeCoordinate(v.y)}))

// Only compare independently verified observations. No write permission is granted here.
export function classifyRetention(expected:RetentionSnapshot,live:RetentionSnapshot):Gate<'POUR_ONLY'|'RETAINED'>{
  let path='/stack/retention/identity'
  try{
    const {reading:old,data:before,ids,...scope}=expected
    const {reading:now,data:after,ids:actual,...current}=live
    assert.deepEqual(current,scope)
    for(const r of [old,now]){
      assert(typeof r.sessionId==='string'&&r.sessionId.trim()===r.sessionId&&r.sessionId)
      assert(r.projectId===scope.target.projectId&&r.pcbUuid===scope.target.pcbUuid)
    }
    assert.notEqual(now.sessionId,old.sessionId)
    assert.deepEqual(now,{...old,sessionId:now.sessionId})
    path='/stack/retention/copper'
    for(const sample of [before,after]){
      assert(exact(sample,'board,copper,observation')&&exact(sample.copper,'lines,vias'))
      assert(exact(sample.observation,'pours,poured,regions,heat'))
    }
    assert.deepEqual(after.board,before.board)
    assert.deepEqual(after.observation.heat,before.observation.heat)
    const lines=before.copper.lines.map(normalizedLine)
    assert(lines.length&&before.observation.pours.length&&before.observation.poured.length)
    assert.deepEqual(bindLines(lines,after.copper.lines).map(normalizedLine),lines)
    assert.deepEqual(holes(after),holes(before))
    path='/stack/retention/pours'
    const {lineIds,viaIds,stitchIds}=ids
    const {pours,regions,poured}=after.observation
    if([pours,regions,poured].every(a=>Array.isArray(a)&&!a.length)){
      assert.deepEqual(actual,{lineIds,viaIds,stitchIds})
      return {ok:true,value:'POUR_ONLY',warnings:[]}
    }
    assert.deepEqual(actual,ids)
    assert.deepEqual(after.observation,before.observation)
    return {ok:true,value:'RETAINED',warnings:[]}
  }catch{return reject('REPLAY_MISMATCH',path,'operator','中断前后工程或铜形证据不一致，禁止写入')}
}

async function activeSessions(io:LibrarySession){
  const rows=await io.list();assert(Array.isArray(rows))
  const active=new Map<string,string>()
  for(const row of rows){
    const {sessionId:id,status}=row
    assert(typeof id==='string'&&id.trim()===id&&id&&typeof status==='string'&&status.trim())
    if(status==='closed')continue
    assert(!active.has(id));active.set(id,status)
  }
  return active
}

/** A closed inspection window alone does not prove the other sessions survived. */
export async function inspectRetention(original:PcbTarget,prior:RetentionSnapshot,seen:Set<string>,io:LibrarySession,
  record:(name:string,value:unknown)=>void):Promise<Gate<'POUR_ONLY'|'RETAINED'>>{
  let pending=false,stage='/stack/inspect/source'
  try{
    const {target,expected}=structuredClone({target:original,expected:prior})
    const {binding,pcbUuid}=target,{projectId}=binding,seed=target.stack!
    const {plan,input}=routeRequest(target,expected.placed,expected.options)
    assert.deepEqual(seed.target,expected.target);assert.deepEqual(binding,expected.binding);assert.deepEqual(plan,expected.plan)
    const candidate=planStackRoutes(plan,input);if(!candidate.ok)return candidate
    const initial=await activeSessions(io)
    const history=new Set([...seen,expected.reading.sessionId,seed.saved.sessionId,seed.reopened.sessionId])
    for(const id of initial.keys())assert(!history.has(id))
    const allowed=[pcbUuid,...binding.pages.map(p=>p.pageUuid)]
    record('inspect-before',[...initial]);stage='/stack/inspect/window'
    const result=await projectWindow(io,history,value=>{pending=value},async({sessionId,reopen,watch,read})=>{
      const guard=await reopen(projectId)
      watch(()=>`if(!await (async()=>{${guard}})())return false;
        const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
        return !d||(${JSON.stringify(allowed)}.includes(d.uuid)&&(!d.parentProjectUuid||d.parentProjectUuid===${JSON.stringify(projectId)}));`)
      record('inspect-open',{sessionId,projectId,pcbUuid})
      stage='/stack/inspect/sheets'
      const source=await pcbSource(target,read);if(!source.ok)return source
      stage='/stack/inspect/board'
      const {data,physical}=await readSingleEnded(read,pcbScope(target,'stack')+pourMeasure(planeNets(plan))+
        'const data=await snapshot();await check();return {data,physical};') as {data:StackData,physical:PhysicalReading}
      record('inspect-sample',{data,physical})
      const reading=checkStackReading(seed,sessionId,physical)
      const placed=verifyPlacedBoard(target,expected.placed.request,source.value,data.board)
      const {route,stitches}=candidate.value,{pours,regions,poured}=data.observation
      const remaining=new Set(data.copper.vias)
      const findHole=(v:typeof route.vias[number])=>{
        const matches=[...remaining].filter(h=>h.net===v.net&&routeCoordinate(h.x)===v.x&&routeCoordinate(h.y)===v.y&&
          h.diameter===v.diameter&&h.hole===v.hole)
        assert(matches.length===1&&remaining.delete(matches[0]));return matches[0].id
      }
      const ids:RetentionSnapshot['ids']={lineIds:bindLines(route.lines,data.copper.lines).map(l=>l.id),
        viaIds:route.vias.map(findHole),stitchIds:stitches.map(findHole)}
      assert(!remaining.size)
      if(pours.length||regions.length||poured.length){
        const intent=planeIntent(plan,input)
        ids.pourIds=boundaries(intent.pours,pours);ids.regionIds=boundaries(intent.regions,regions)
      }
      const live={plan,placed,options:expected.options,binding,target:seed.target,reading,data,ids}
      record('inspect-live',live)
      return classifyRetention(expected,live)
    })
    pending=true
    const final=await activeSessions(io);assert.deepEqual(final,initial)
    record('inspect-closed',[...final]);pending=false
    return result
  }catch(e){return pending?reject('CLEANUP_PENDING',stage,'operator','未确认检查窗口关闭或原会话发生变化，停止恢复'):
    pairFailure(e)??reject('REPLAY_MISMATCH',stage,'operator','无法核对原工程或保留图元，禁止写入')}
}
