import assert from 'node:assert/strict'
import {auditSheet,sheetProbe} from '../../lceda/schematic-sheet.ts'
import {pageGuard} from '../../lceda/workflow.ts'
import type {Gate} from './fact.ts'
import {drawSheets,type SheetContext,type SheetIO} from './sheet-draw.ts'
import {activateSheet,expectedIdentities,exportSheetIds,readVerifiedSheets,sheetScope} from './sheet-readback.ts'
import {verifySheets,type SheetInput} from './sheets.ts'

type Drawing=Extract<Awaited<ReturnType<typeof drawSheets>>,{ok:true}>['value']
type Receipt=Extract<Awaited<ReturnType<typeof readVerifiedSheets>>,{ok:true}>['value']
type Context=SheetIO & {first:SheetContext,record:(name:string,data:unknown)=>void,stage:(label:string)=>void}
export type SavedSheets=Drawing & {sessionId:string,receipt:Receipt,summary:ReturnType<typeof summarize>}

function summarize({pages,global,erc,evidence}:Receipt){
  const parts=pages.flatMap(p=>p.parts)
  return {parts:parts.length,pins:parts.flatMap(p=>p.pins).length,nets:global.length,pages:pages.length,
    unused:pages.flatMap(p=>p.unused).length,erc:{...erc},evidence}
}

// Recheck the first read against the same immutable plan and branch intents as the second.
// The editor may renumber wires, reorder pins or reverse a path when loading the file.
function checkSaved(request:Omit<SheetInput,'frame'>,first:SheetContext,saved:SavedSheets){
  const {input,plan,binding,receipt,sessionId,summary}=saved
  assert(sessionId.trim()&&first.sessionId.trim()&&first.sessionId!==sessionId)
  assert.deepEqual({...request,frame:input.frame},input)
  const {projectId,schematicUuid,schematicName,pages}=binding
  assert(first.projectId===projectId&&first.schematicUuid===schematicUuid&&first.schematicName===schematicName)
  assert.equal(first.pcbUuid,binding.pcbUuid)
  assert(first.pageUuid===pages[0].pageUuid&&first.pageName===pages[0].pageName)
  assert.deepEqual(pages.map(p=>p.id),plan.pages.map(p=>p.id))
  assert(verifySheets(input,plan,receipt.pages,receipt.global).ok)
  assert.deepEqual(receipt.erc,{errors:0,warnings:0})
  assert.deepEqual(summarize(receipt),summary)
  const expected:string[]=[]
  for(const {id,pageUuid,pageName,intent,instances} of pages){
    const row=receipt.pages.find(p=>p.id===id)!
    assert(pageName?.trim()&&instances)
    assert.deepEqual(row.target,{projectId,schematicUuid,pageUuid})
    assert.deepEqual(row.intent,intent)
    for(const name of intent.expectedLabels)expected.push(JSON.stringify([pageUuid,name]))
  }
  const wires=receipt.wires
  assert(wires.every(w=>w.id.trim())&&new Set(wires.map(w=>JSON.stringify([w.pageUuid,w.id]))).size===wires.length)
  assert.deepEqual(wires.map(w=>JSON.stringify([w.pageUuid,w.globalNetName])).sort(),expected.sort())
}

async function savePages({input,plan,binding}:Drawing,{read,record,stage,first}:Context){
  const {projectId,schematicUuid}=binding
  record('sheets-binding',{plan,binding})
  stage('save/ids')
  const last=binding.pages.at(-1)!.pageUuid
  record('intent-sheet-ids',{projectId,schematicUuid,pageUuid:last})
  const exported=await exportSheetIds(binding,last,read)
  const uniqueIds=Object.fromEntries(exported.map(s=>{const [id,ref]=JSON.parse(s);return [ref,id]}))
  assert.deepEqual(exported,expectedIdentities(input,uniqueIds))
  record('sheet-ids',uniqueIds)
  for(const {id,pageUuid,intent} of binding.pages){
    stage('save/'+id)
    assert(await read(activateSheet(binding,pageUuid))===true)
    const snapshot=await read(sheetProbe(projectId,pageUuid,true)) as Parameters<typeof auditSheet>[0]
    auditSheet(snapshot,intent.area,intent.partCount,intent.expectedLabels,intent.expectedRoutes)
    record('intent-save-'+id,{sessionId:first.sessionId,projectId,schematicUuid,pageUuid,snapshot})
    const ok=await read(`${sheetScope(binding)}${pageGuard({projectId,pageUuid})}
      await guard();if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)return false;
      await authorized();await guard();
      const ok=await eda.sch_Document.save();
      await authorized();await guard();return ok===true;`)
    record('save-'+id,{pageUuid,ok})
    assert(ok===true)
  }
  return uniqueIds
}

/** The session owner opens and closes the project. A second session must only read it. */
export async function runSheets(request:Omit<SheetInput,'frame'>,ctx:Context,saved?:SavedSheets):Promise<SavedSheets>{
  const {read,record,stage,place}=ctx,first=structuredClone(ctx.first)
  const label=saved===undefined?'saved':'reopened'
  function checked<T>(gate:Gate<T>):T{
    if(gate.ok)return gate.value
    stage(label+gate.issues[0].path)
    throw Error(gate.issues[0].code)
  }
  stage(label+'/sheets')
  let drawing:Drawing,initial:Record<string,string>|undefined
  if(saved!==undefined){
    saved=structuredClone(saved)
    checkSaved(request,first,saved)
    drawing=saved
  }else{
    let seq=0
    drawing=checked(await drawSheets(request,first,{...ctx,place:async(page,args)=>{
      const key='sheet-place-'+(++seq),{projectId,sessionId,schematicUuid,pageUuid}=page
      record('intent-'+key,{projectId,sessionId,schematicUuid,pageUuid,args})
      const result=await place(page,args)
      record(key,result)
      return result
    }}))
    initial=await savePages(drawing,{...ctx,first})
  }
  const {input,plan,binding}=drawing,sessionId=first.sessionId
  stage(label+'/readback')
  const receipt=checked(await readVerifiedSheets(input,plan,binding,read)),summary=summarize(receipt)
  if(initial){stage('saved/ids');assert.deepEqual(receipt.uniqueIds,initial)}
  record(label+'-sheets-receipt',{sessionId,receipt,summary})
  if(saved){
    stage('reopened/compare')
    assert.deepEqual(summary,saved.summary)
    assert.deepEqual(receipt.uniqueIds,saved.receipt.uniqueIds)
    const layout=({pages}:Receipt)=>pages.map(({id,pageUuid,snapshot:{frame,parts,wires,text,textCount}})=>
      ({id,pageUuid,frame,parts,wires,text,textCount})).sort((a,b)=>a.id.localeCompare(b.id))
    assert.deepEqual(layout(receipt),layout(saved.receipt))
  }
  return {input,plan,binding,receipt,summary,sessionId}
}
