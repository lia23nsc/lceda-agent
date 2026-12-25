import assert from 'node:assert/strict'
import {AsyncLocalStorage} from 'node:async_hooks'
import {parseProtelNetlist,type PinNet} from '../../lceda/schematic-netlist.ts'
import {routeKey,sheetProbe,type SheetIntent} from '../../lceda/schematic-sheet.ts'
import {pageGuard,wirePoints} from '../../lceda/workflow.ts'
import {reject,type Gate} from './fact.ts'
import {sameManufacturer} from './library-match.ts'
import {consistentInstances,frozenIds,verifyInstance,type InstanceBinding} from './placed.ts'
import {planSheets,verifySheets,type SheetInput,type SheetPage,type SheetPlan,type SheetReadback} from './sheets.ts'

type BoundPage={id:string,pageUuid:string,pageName?:string,intent:SheetIntent,instances?:Record<string,InstanceBinding>}
export type SheetBinding={projectId:string,schematicUuid:string,schematicName?:string,pcbUuid?:string,pages:BoundPage[]}
type Wire={id:string,net:string,line:unknown}
type GlobalWire={pageUuid:string,id:string,globalNetName:string}
type Receipt={pages:SheetReadback[],global:PinNet[],uniqueIds:Record<string,string>,wires:GlobalWire[],evidence:'tree'|'exports',erc:{errors:number,warnings:number}}
export type LocalPart=Omit<SheetReadback['parts'][number],'pins'> & {id:string,uniqueId:string,manufacturer:string,
  pins:{number:string,name:string,x:number,y:number,noConnected:boolean}[]}

// Bind the complete authorized page set before selecting any document, and check it again at the end.
export function sheetScope({projectId,schematicUuid,schematicName,pcbUuid,pages}:SheetBinding){return `
  const sameProject=async()=>{
    const p=await eda.dmt_Project.getCurrentProjectInfo();
    return (p?.uuid||p?.projectUuid)===${JSON.stringify(projectId)};
  };
  const authorized=async()=>{
    if(!await sameProject())throw Error('scope');
    const boards=await eda.dmt_Board.getAllBoardsInfo(),s=boards?.length===1?boards[0].schematic:null;
    const ids=${JSON.stringify(pages.map(p=>[p.pageUuid,p.pageName]))};
    if(!await sameProject()||s?.uuid!==${JSON.stringify(schematicUuid)}||
       ${pcbUuid?`boards[0].pcb?.uuid!==${JSON.stringify(pcbUuid)}||`:''}
       ${schematicName?`s.name!==${JSON.stringify(schematicName)}||`:''}
       s.page.length!==ids.length||!ids.every(([uuid,name])=>s.page.some(p=>p.uuid===uuid&&(!name||p.name===name))))throw Error('scope');
  };
  await authorized();`}

export function activateSheet(binding:SheetBinding,pageUuid:string){
  assert(binding.pages.some(p=>p.pageUuid===pageUuid))
  return `${sheetScope(binding)}
    const u=${JSON.stringify(pageUuid)};await eda.dmt_EditorControl.openDocument(u);
    if(await eda.dmt_EditorControl.waitForDocumentReady(u,20000)!==true)return false;
    ${pageGuard({...binding,pageUuid})}await authorized();await guard();return true;`
}

export const pageParts=`
  const id=c=>c.getState_PrimitiveId?.()??c.primitiveId;
  const xy=c=>({x:c.getState_X?.()??c.x,y:c.getState_Y?.()??c.y});
  const parts=[];
  for(const c of await eda.sch_PrimitiveComponent.getAll('part')){
    const d=c.getState_Component?.()??c.component,s=c.getState_Symbol?.()??c.symbol,f=c.getState_Footprint?.()??c.footprint;
    if(!id(c)||!d.libraryUuid||s.libraryUuid!==d.libraryUuid||f.libraryUuid!==d.libraryUuid||
      (c.getState_Supplier?.()??c.supplier)!=='LCSC')throw Error('library');
    const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id(c));
    parts.push({id:id(c),uniqueId:c.getState_UniqueId?.()??c.uniqueId,ref:c.getState_Designator?.()??c.designator,...xy(c),manufacturer:c.getState_Manufacturer?.()??c.manufacturer,
      mpn:c.getState_ManufacturerId?.()??c.manufacturerId,lcsc:c.getState_SupplierId?.()??c.supplierId,
      libraryUuid:d.libraryUuid,deviceUuid:d.uuid,symbolUuid:s.uuid,footprintUuid:f.uuid,
      pins:pins.map(p=>({number:p.getState_PinNumber?.()??p.pinNumber,name:p.getState_PinName?.()??p.pinName,
        noConnected:p.getState_NoConnected?.()??p.noConnected,...xy(p)}))});
    await guard();
  }`
const local=`${pageParts}
  const wires=(await eda.sch_PrimitiveWire.getAll()).map(w=>({id:id(w),net:w.net||w.getState_Net?.(),line:w.line}));
  const issues=await eda.sch_Drc.check(true,false,true);
  await guard();
  return {parts,wires,clean:Array.isArray(issues)&&issues.length===0};`

// Protel2 has no persistent component UID and omits open pins. Bind both to the native export.
function exportIds(projectId:string){return `
  await guard();
  const native=await eda.sch_ManufactureData.getNetlistFile('verify','JLCEDA');
  const doc=JSON.parse(await native.text());
  if(doc.projectId!==${JSON.stringify(projectId)})return null;
  const ids=Object.entries(doc.components).map(([key,c])=>{
    if(!key||key!==c.props['Unique ID'])throw Error('identity');
    const pins=Object.entries(c.pinInfoMap).map(([k,p])=>{
      if(k!==p.number)throw Error('pin');
      return JSON.stringify([p.number,p.name,p.net]);
    });
    return JSON.stringify([key,c.props.Designator,pins.sort()]);
  });`}

// JLCEDA can assign UIDs on first export. The export never substitutes for a local reread.
export async function exportSheetIds(binding:SheetBinding,pageUuid:string,read:(code:string)=>Promise<unknown>){
  const ids=await read(`${sheetScope(binding)}${pageGuard({...binding,pageUuid})}
    await guard();if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)return null;
    ${exportIds(binding.projectId)}
    await authorized();await guard();return ids;`) as string[]
  assert(Array.isArray(ids)&&ids.length)
  return ids.sort()
}

export function expectedIdentities(input:SheetInput,uniqueIds:Record<string,string>){
  const names=new Map(input.design.compiled.wiring.nets.flatMap(n=>n.pins.map(pin=>[pin,n.name] as const)))
  assert.deepEqual(Object.keys(uniqueIds).sort(),[...input.design.library.keys()].sort())
  assert.equal(new Set(Object.values(uniqueIds)).size,input.design.library.size)
  return [...input.design.library].map(([ref,d])=>{
    assert(uniqueIds[ref].trim())
    return JSON.stringify([uniqueIds[ref],ref,d.pins.map(({number,name})=>
      JSON.stringify([number,name,names.get(ref+'.'+number)??''])).sort()])
  }).sort()
}

// A project-local library alias must resolve to exactly one source, across every page.
export function checkInstances(plan:SheetPlan,binding:SheetBinding){
  if(!binding.pages.some(p=>p.instances))return
  const all:InstanceBinding[]=[]
  for(const page of plan.pages){
    const instances=binding.pages.find(p=>p.id===page.id)!.instances!
    assert.deepEqual(Object.keys(instances).sort(),page.parts.map(p=>p.ref).sort())
    all.push(...Object.values(instances))
  }
  assert(consistentInstances(all))
}

export function checkPageParts(input:SheetInput,page:SheetPage,bound:BoundPage,devices:LocalPart[]){
  assert.equal(new Set(devices.map(p=>p.id)).size,devices.length)
  assert.deepEqual(devices.map(d=>d.ref).sort(),page.parts.map(p=>p.ref).sort())
  for(const p of devices){
    const d=input.design.library.get(p.ref)!,position=page.parts.find(r=>r.ref===p.ref)!
    assert(p.id&&p.x===position.x&&p.y===position.y&&p.mpn===d.mpn&&p.lcsc===d.lcsc)
    assert(sameManufacturer(d.manufacturer,p.manufacturer))
    const {libraryUuid,deviceUuid,symbolUuid,footprintUuid}=p
    assert(verifyInstance(p.id,{libraryUuid,deviceUuid,symbolUuid,footprintUuid},d,bound.instances?.[p.ref]))
  }
}

// Connected pins must meet endpoints. A wire crossing an otherwise unused pin is also unsafe.
function geometry(input:SheetInput,devices:LocalPart[],wires:Wire[]){
  const paths=wires.map(w=>({...w,points:wirePoints(w.line)}))
  const groups=new Map<string,string[]>(),unused:string[]=[]
  const parts=devices.map(({id,manufacturer,uniqueId,pins,...part})=>{
    return {...part,...frozenIds(input.design.library.get(part.ref)!),pins:pins.map(({number,name,x,y,noConnected})=>{
      assert(Number.isFinite(x)&&Number.isFinite(y))
      const pin=part.ref+'.'+number,contacts=new Set<string>()
      for(const {net,points} of paths){
        if([points[0],points.at(-1)!].some(p=>p.x===x&&p.y===y))contacts.add(net)
        else for(let i=1;i<points.length;i++){
          const a=points[i-1],b=points[i]
          if((x-a.x)*(x-b.x)<=0&&(y-a.y)*(y-b.y)<=0)assert((x-a.x)*(b.y-a.y)!==(y-a.y)*(b.x-a.x))
        }
      }
      assert(contacts.size<=1&&noConnected===(contacts.size===0))
      if(!contacts.size)unused.push(pin)
      for(const net of contacts)groups.set(net,[...groups.get(net)??[],pin])
      return {number,name}
    })}
  })
  return {parts,unused,nets:[...groups].map(([name,pins])=>({name,pins}))}
}

export type ReadSample={sourceReads:number,pageActivations:number,sdkInvokes:number,netlistExports:number,
  invalidations:number,elapsedMs:number}

type ReadObserver=(sample:ReadSample)=>void
const sheetObserver=new AsyncLocalStorage<ReadObserver>()
export function withSheetReads<T>(observe:ReadObserver,run:()=>T):T{
  return sheetObserver.run(observe,run)
}

/** The caller owns the session. This only activates authorized pages and reads, with no save or project operations. */
export async function readVerifiedSheets(input:SheetInput,plan:SheetPlan,binding:SheetBinding,
  invoke:(code:string)=>Promise<unknown>,observe=sheetObserver.getStore()):Promise<Gate<Receipt>>{
  const start=performance.now()
  let sdkInvokes=0,pageActivations=0,netlistExports=0,invalidations=1
  const read=(code:string)=>{sdkInvokes++;return invoke(code)}
  const activate=async(pageUuid:string)=>{
    assert(await read(activateSheet(binding,pageUuid))===true)
    pageActivations++
  }
  let stage='/binding'
  try{
    ;({input,plan,binding}=structuredClone({input,plan,binding}))
    const expected=planSheets(input)
    if(!expected.ok)return expected
    assert.deepEqual(plan,expected.value)
    const {projectId,schematicUuid,pages}=binding
    assert(projectId.trim()&&schematicUuid.trim()&&pages.every(p=>p.pageUuid.trim()))
    assert.equal(new Set(pages.map(p=>p.pageUuid)).size,pages.length)
    assert.deepEqual(pages.map(p=>p.id).sort(),plan.pages.map(p=>p.id).sort())
    checkInstances(plan,binding)
    const actual:SheetReadback[]=[],observed:GlobalWire[]=[],uniqueIds:Record<string,string>={}
    let firstExport:string[]|undefined
    const pageIds=new Set(pages.map(p=>p.pageUuid))
    for(const bound of pages){
      const {id,pageUuid,intent}=bound
      const target={projectId,schematicUuid,pageUuid},guard=pageGuard(target)+'await guard();'
      stage='/sheets/'+id+'/activate'
      await activate(pageUuid)
      stage='/sheets/'+id+'/snapshot'
      // Keep snapshot, local ERC, and identity comparison in one SDK call to avoid a stale read gap.
      const observation=await read(`${sheetScope(binding)}${guard}
        let phase='/snapshot';try{
        const identity=items=>items.map(c=>JSON.stringify([
          c.getState_PrimitiveId?.()??c.primitiveId??'',c.getState_UniqueId?.()??c.uniqueId??'',
          c.getState_Designator?.()??c.designator??''])).sort();
        const before=identity(await eda.sch_PrimitiveComponent.getAll('part'));
        await authorized();await guard();
        const snapshot=await (async()=>{${sheetProbe(projectId,pageUuid,true)}})();
        await authorized();await guard();
        phase='/erc';
        const data=await (async()=>{${local}})();
        await authorized();await guard();
        phase='/identity';
        const after=identity(await eda.sch_PrimitiveComponent.getAll('part'));
        await authorized();await guard();
        if(JSON.stringify(before)!==JSON.stringify(after))throw Error('source changed');
        return {snapshot,data};
        }catch{return {failed:phase};}
      `) as {snapshot:SheetReadback['snapshot'],data:{parts:LocalPart[],wires:Wire[],clean:boolean}}|{failed:string}
      if('failed' in observation){stage='/sheets/'+id+observation.failed;throw Error('sheet readback failed')}
      const {snapshot,data}=observation
      stage='/sheets/'+id+'/erc'
      assert(data.clean===true)
      stage='/sheets/'+id+'/parts'
      assert(Array.isArray(data.wires)&&new Set(data.wires.map(w=>w.id)).size===data.wires.length)
      checkPageParts(input,plan.pages.find(p=>p.id===id)!,bound,data.parts)
      stage='/sheets/'+id+'/uid'
      if(!firstExport&&data.parts.some(p=>!p.uniqueId)){
        firstExport=await exportSheetIds(binding,pageUuid,read)
        netlistExports++
        const fresh=await read(sheetScope(binding)+guard+pageParts+'return parts;') as LocalPart[]
        const withoutIds=(parts:LocalPart[])=>parts.map(({uniqueId,...p})=>p)
        assert.deepEqual(withoutIds(fresh),withoutIds(data.parts))
        for(const [i,p] of data.parts.entries())if(p.uniqueId)assert.equal(fresh[i].uniqueId,p.uniqueId)
        data.parts=fresh
      }
      for(const p of data.parts){
        assert(p.uniqueId.trim()&&!Object.hasOwn(uniqueIds,p.ref))
        uniqueIds[p.ref]=p.uniqueId
      }
      stage='/sheets/'+id+'/contacts'
      const route=({net,line}:Pick<Wire,'net'|'line'>)=>routeKey(net,wirePoints(line))
      assert.deepEqual(data.wires.map(route).sort(),snapshot.paths?.map(route).sort())
      for(const w of data.wires){
        assert(w.id.trim()&&w.net.trim())
        observed.push({pageUuid,id:w.id,globalNetName:w.net})
      }
      actual.push({...target,target,id,intent,snapshot,...geometry(input,data.parts,data.wires),endpoints:[]})
    }
    stage='/global'
    const identities=expectedIdentities(input,uniqueIds)
    if(firstExport)assert.deepEqual(firstExport,identities)
    const guard=pageGuard(actual.at(-1)!)+'await guard();'
    const result=await read(`${guard}${sheetScope(binding)}
      if((await eda.sch_Document.waitForAllDocsConsistent())?.ok!==true)return null;
      await guard();const tree=await eda.sch_Net.getCurrentProjectAllNets();
      if(!Array.isArray(tree)||tree.length>1||tree.length&&tree[0].schematicUuid!==${JSON.stringify(schematicUuid)})return null;
      const nets=tree.length?tree[0].nets.map(({net,wires})=>({net,wires:wires.map(({pageUuid,id,globalNetName})=>({pageUuid,id,globalNetName}))})):null;
      const file=await eda.sch_ManufactureData.getNetlistFile('verify','Protel2'),raw=await file.text();
      if(nets!==null){${exportIds(projectId)}
        await authorized();await guard();return {nets,raw,ids};}
      await authorized();await guard();return {nets,raw};`) as {nets:{net:string,wires:GlobalWire[]}[]|null,raw:string,ids:string[]}
    assert(/^\s*PROTEL NETLIST 2\.0\b/i.test(result.raw))
    netlistExports+=result.nets===null?1:2
    const global=parseProtelNetlist(result.raw),wires:GlobalWire[]=[]
    if(result.nets===null){
      // Some SDK versions report [] even on a populated page. Require two full exports per page.
      for(const {id,pageUuid} of pages){
        stage='/sheets/'+id+'/exports'
        await activate(pageUuid)
        const exported=await read(`${sheetScope(binding)}${pageGuard({projectId,pageUuid})}await guard();
          const raw=await (await eda.sch_ManufactureData.getNetlistFile('verify','Protel2')).text();
          ${exportIds(projectId)}
          await authorized();await guard();return {raw,ids};`) as {raw:string,ids:string[]}
        netlistExports+=2
        assert.deepEqual(exported.ids.sort(),identities.sort())
        assert(/^\s*PROTEL NETLIST 2\.0\b/i.test(exported.raw))
        const canonical=(nets:PinNet[])=>nets.map(n=>JSON.stringify([n.name,[...n.pins].sort()])).sort()
        assert.deepEqual(canonical(parseProtelNetlist(exported.raw)),canonical(global))
      }
      wires.push(...observed)
    }else{
      assert.deepEqual(result.ids.sort(),identities.sort())
      assert.equal(new Set(result.nets.map(n=>n.net)).size,result.nets.length)
      for(const n of result.nets){
        assert(n.wires.length&&n.wires.every(w=>w.globalNetName===n.net&&pageIds.has(w.pageUuid)))
        wires.push(...n.wires)
      }
      const byId=(a:GlobalWire,b:GlobalWire)=>a.pageUuid.localeCompare(b.pageUuid)||a.id.localeCompare(b.id)
      assert.deepEqual(wires.sort(byId),observed.sort(byId))
    }
    const cross=new Set(global.map(n=>n.name).filter(n=>new Set(wires.filter(w=>w.globalNetName===n).map(w=>w.pageUuid)).size>1))
    for(const row of actual)row.endpoints=row.nets.flatMap(({name,pins})=>cross.has(name)?pins.map(pin=>({name,pin})):[])
    const checked=verifySheets(input,plan,actual,global)
    if(!checked.ok)return checked
    invalidations=0
    return {ok:true,value:{pages:actual,global,uniqueIds,wires,evidence:result.nets?'tree':'exports',erc:{errors:0,warnings:0}},warnings:[]}
  }catch{return reject('SHEET_UNVERIFIED',stage,'operator','无法确认原工程图页、导线归属、全局网表或官方检查结果')}
  finally{
    try{observe?.({sourceReads:1,pageActivations,sdkInvokes,netlistExports,invalidations,elapsedMs:performance.now()-start})}
    catch{/* Optional diagnostics cannot change the gate. */}
  }
}
