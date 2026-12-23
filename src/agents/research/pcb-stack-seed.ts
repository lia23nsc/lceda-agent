import assert from 'node:assert/strict'
import {analyzeLayers,READ_LAYERS_JS} from '../../lceda/pcb-layers.ts'
import {pageGuard} from '../../lceda/workflow.ts'
import {exact,reject} from './fact.ts'
import {verifyStackReadings,type StackReading} from './pcb-stack-evidence.ts'
import type {PhysicalReading} from './pcb-stack-source.ts'
import type {StackInput} from './pcb-stack.ts'

/** The importer supplies the independently reopened copy after verifying its factory sources and closing both windows. */
export type StackSeed={input:StackInput,target:{projectId:string,pcbUuid:string,schematicUuid:string,pageUuid:string},
  name:string,team:string,saved:StackReading,reopened:StackReading}

export function verifyStackSeed(seed:StackSeed):ReturnType<typeof verifyStackReadings>{
  try{
    const {input,target,name,team,saved,reopened}=seed,{projectId,pcbUuid,schematicUuid,pageUuid}=target
    const ids=[pcbUuid,schematicUuid,pageUuid]
    assert(typeof name==='string'&&/^stack-copy-[a-f\d]{8}$/.test(name)&&typeof team==='string'&&team.trim()===team&&team)
    assert(exact(target,'projectId,pcbUuid,schematicUuid,pageUuid')&&typeof projectId==='string'&&/^[a-f\d]{32}$/i.test(projectId))
    assert(ids.every(id=>typeof id==='string'&&/^[a-f\d]{16}$/i.test(id))&&new Set(ids).size===3)
    assert(input.profile==='JLC04161H-7628')
    return verifyStackReadings(input,target,saved,reopened)
  }catch{return reject('STACK_IDENTITY','/stack/seed','operator','需核准的独立四层空板副本及两次完整回执')}
}

export function checkStackReading(seed:StackSeed,sessionId:string,reading:PhysicalReading):StackReading{
  assert(verifyStackSeed(seed).ok&&sessionId!==seed.saved.sessionId)
  const {projectId,pcbUuid}=seed.target,{phys,stack}=reading
  for(const [key,value] of Object.entries({projectId,pcbUuid,sessionId})){
    if(Object.hasOwn(reading,key))assert.equal(Reflect.get(reading,key),value)
  }
  const actual={projectId,pcbUuid,sessionId,phys,stack}
  assert(verifyStackReadings(seed.input,seed.target,seed.reopened,actual).ok)
  return actual
}

/** Check ownership before selecting the PCB. The caller verifies the complete page set via sheetScope. */
function owner({target,name,team}:StackSeed){return `
  const {projectId,pcbUuid,schematicUuid,pageUuid}=${JSON.stringify(target)};
  const ownsBoard=async()=>{
    const info=await eda.dmt_Project.getProjectInfo(projectId),boards=await eda.dmt_Board.getAllBoardsInfo();
    const p=await eda.dmt_Project.getCurrentProjectInfo(),sch=boards?.[0]?.schematic;
    if((p?.uuid||p?.projectUuid)!==projectId||info?.uuid!==projectId||info.friendlyName!==${JSON.stringify(name)}||
       info.teamUuid!==${JSON.stringify(team)}||p.friendlyName!=null&&p.friendlyName!==info.friendlyName||
       p.teamUuid!=null&&p.teamUuid!==info.teamUuid||boards?.length!==1||boards[0].pcb?.uuid!==pcbUuid||
       sch?.uuid!==schematicUuid||sch.page?.filter(page=>page.uuid===pageUuid).length!==1)throw Error('owner');
  };await ownsBoard();`}

/** Embed as an await expression immediately before writes on an already active PCB. No document switch. */
export function stackGuard(seed:StackSeed,includeLayers=false){
  assert(verifyStackSeed(seed).ok)
  const {target:{projectId,pcbUuid},reopened:{phys,stack}}=seed
  return `await (async()=>{${owner(seed)}${pageGuard({projectId,pageUuid:pcbUuid})}
    await guard();const stack=${READ_LAYERS_JS};
    const [head,...rows]=(await eda.sys_FileManager.getDocumentSource()).split(/\\r?\\n/);
    const cut=head.indexOf('||'),h=JSON.parse(head.slice(0,cut)),doc=JSON.parse(head.slice(cut+2,-1));
    if(h.type!=='DOCHEAD'||doc.docType!=='PCB'||doc.uuid!==pcbUuid||head!==JSON.stringify(h)+'||'+JSON.stringify(doc)+'|'||
       !(Object.keys(h).length===1||Object.keys(h).length===2&&Number.isSafeInteger(h.ticket))||
       typeof doc.client!=='string'||!doc.client.trim()||typeof doc.version!=='string'||!doc.version.trim()||!Number.isSafeInteger(doc.updateTime)||
       rows.some(line=>line.includes('DOCHEAD')))throw Error('document');
    const phys=rows.filter(line=>line.includes('LAYER_PHYS'));
    const evidence=(${analyzeLayers.toString()})(stack);
    if(stack.count!==4||JSON.stringify(evidence)!==${JSON.stringify(JSON.stringify(analyzeLayers(stack)))}||
       !stack.layers.every(l=>Number.isSafeInteger(l.id))||new Set(stack.layers.map(l=>l.id)).size!==stack.layers.length||
       !evidence.activeCopper.every(id=>stack.layers.find(l=>l.id===id)?.type==='SIGNAL')||
       JSON.stringify(stack.stackup)!==${JSON.stringify(JSON.stringify(stack.stackup))}||
       JSON.stringify([...phys].sort())!==${JSON.stringify(JSON.stringify([...phys].sort()))})throw Error('stack');
    await ownsBoard();await guard();return ${includeLayers?'{evidence,physical:{phys,stack}}':'{phys,stack}'};
  })()`
}

/** Drawing a schematic never grants permission to overwrite existing PCB primitives. */
export function emptyStackProbe(seed:StackSeed){
  return `${owner(seed)}
    await eda.dmt_EditorControl.openDocument(pcbUuid);
    if(await eda.dmt_EditorControl.waitForDocumentReady(pcbUuid,20000)!==true)return null;
    ${pageGuard({projectId:seed.target.projectId,pageUuid:seed.target.pcbUuid})}await guard();
    for(const k of ['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad',
      'String','Object','Image','Dimension','Attribute']){
      const items=await eda['pcb_Primitive'+k].getAll();if(!Array.isArray(items)||items.length)throw Error('occupied');
    }
    return ${stackGuard(seed)};`
}

export function emptySeedPage({target}:StackSeed){return `${pageGuard(target)}await guard();
  for(const k of ['part','netflag','netport','nonElectrical_symbol','short_symbol','offPageConnector','diffPairsFlag','block_symbol']){
    const items=await eda.sch_PrimitiveComponent.getAll(k);if(!Array.isArray(items)||items.length)return false;
  }
  const wires=await eda.sch_PrimitiveWire.getAll();await guard();return Array.isArray(wires)&&wires.length===0;`}
