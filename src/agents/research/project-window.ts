import assert from 'node:assert/strict'
import {realpathSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {freshSessionProbe} from '../../tools/eda.ts'
import type {LibrarySession} from './library-session.ts'

export function receipts(dir:string){
  return (name:string,data:unknown)=>{
    assert.equal(realpathSync(dir),dir)
    assert(/^[\w-]+$/.test(name))
    writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2),{flag:'wx',mode:0o600})
  }
}

async function sessions(io:LibrarySession){
  const rows=await io.list()
  assert(Array.isArray(rows)&&[...rows].every(s=>typeof s?.sessionId==='string'&&s.sessionId.trim()&&s.status))
  return rows as {sessionId:string,status:string}[]
}

const blank=`return await eda.dmt_Project.getCurrentProjectInfo()==null&&await eda.dmt_Project.getReadyState()==='notLoaded';`
type Guard=()=>string
type Window={sessionId:string,read:(code:string)=>Promise<unknown>,watch:(guard:Guard)=>void,
  bind:(id:string)=>Promise<string>,reopen:(id:string)=>Promise<string>}

/** Take ownership only of a fresh blank session. Never retry an uncertain open or close. */
export async function projectWindow<T>(io:LibrarySession,seen:Set<string>,pending:(value:boolean)=>void,
  run:(window:Window)=>Promise<T>){
  for(const row of await sessions(io))seen.add(row.sessionId)
  pending(true)
  const sessionId=await io.open()
  assert(typeof sessionId==='string'&&sessionId.trim()&&!seen.has(sessionId))
  seen.add(sessionId)
  const read=(code:string)=>io.invoke(sessionId,code)
  let owner:Guard=()=>blank
  const watch=(guard:Guard)=>{owner=guard}
  const bind=async(id:string)=>{
    assert(id.trim())
    const scope=`const p=await eda.dmt_Project.getCurrentProjectInfo();return (p?.uuid||p?.projectUuid)===${JSON.stringify(id)};`
    watch(()=>scope)
    assert(await read(scope)===true)
    return scope
  }
  const reopen=async(id:string)=>{
    assert(id.trim())
    const code=`const u=${JSON.stringify(id)};return await eda.dmt_Project.openProject(u)===true&&await eda.dmt_Project.waitForReady(u,20000)===true;`
    assert(await read(code)===true)
    return bind(id)
  }
  try{
    assert(await read(blank)===true&&await read(freshSessionProbe)==='ready'&&await read(blank)===true)
    return await run({sessionId,read,watch,bind,reopen})
  }finally{
    assert(await read(owner())===true)
    const closed=await io.close(sessionId) as {status?:string,sessionId?:string}
    assert(closed?.status==='closed'&&(closed.sessionId===undefined||closed.sessionId===sessionId))
    assert(!(await sessions(io)).some(s=>s.sessionId===sessionId&&s.status!=='closed'))
    pending(false)
  }
}
