import {isDeepStrictEqual} from 'node:util'
import type {PinNet} from '../../lceda/schematic-netlist.ts'

type Input={taskId:string,revision:number,approved:string,digest:string,parts:string[],nets:PinNet[]}
type Result={session?:string,project?:string,parts?:string[],nets?:PinNet[],errors?:number,saved?:boolean,closed?:boolean}
type Stage='PROJECT'|'SELECT'|'PLACE'|'WIRE'|'REVIEW'|'CLOSE'|'REOPEN'

// Offline receipt replay only. No capability to open a real project.
export async function runResearchDesign(input:Input,tool:(stage:Stage,project?:string,session?:string)=>Promise<Result>){
 if(!input.taskId||!Number.isSafeInteger(input.revision)||input.revision<1||!input.approved||
   input.approved!==input.digest||!input.parts.length||!input.nets.length)throw Error('STALE')
 const records:{stage:Stage,result:Result}[]=[]
 let project:string|undefined,session:string|undefined
 async function call(stage:Stage){
   const result=await tool(stage,project,session)
   records.push({stage,result:structuredClone(result)})
   return result
 }
 async function close(){
   if(!session||!project||!(await call('CLOSE')).closed)throw Error('CLEANUP_PENDING')
   session=undefined
 }
 const first=await call('PROJECT')
 if(!first.project||!first.session)throw Error('IDENTITY_MISMATCH')
 project=first.project
 session=first.session
 try{
   for(const stage of ['SELECT','PLACE'] as const){
     const r=await call(stage)
     if(r.project!==project||r.session!==session||!isDeepStrictEqual(r.parts,input.parts))throw Error('PART_MISMATCH')
   }
   for(const stage of ['WIRE','REVIEW'] as const){
     const r=await call(stage)
     if(r.project!==project||r.session!==session||!isDeepStrictEqual(r.nets,input.nets))throw Error('REPLAY_MISMATCH')
     if(stage==='REVIEW'&&(r.errors!==0||r.saved!==true))throw Error('REVIEW_FAILED')
   }
 }finally{await close()}
 const next=await call('REOPEN')
 if(next.project!==project||!next.session||next.session===first.session)throw Error('IDENTITY_MISMATCH')
 session=next.session
 try{
   if(!isDeepStrictEqual(next.nets,input.nets))throw Error('REPLAY_MISMATCH')
 }finally{await close()}
 return {mode:'fixture' as const,input,records,stage:'REOPEN'}
}

import {createHash} from 'node:crypto'
export function digestPlan(value:unknown){
  const json=JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)
  return createHash('sha256').update(json).digest('hex')
}
