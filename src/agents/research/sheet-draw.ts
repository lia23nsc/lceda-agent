import assert from 'node:assert/strict'
import {boxFromPins,type Obstacle} from '../../lceda/body-collision.ts'
import {planSchematicLayout,type LayoutPin} from '../../lceda/schematic-plan.ts'
import {auditSheet,routeKey,sheetProbe} from '../../lceda/schematic-sheet.ts'
import {addNetLabel,drawWire,getPinGeometry,pageGuard,type LcedaContext} from '../../lceda/workflow.ts'
import {reject,type Gate} from './fact.ts'
import {bindPins,frozenIds,lockDesign,verifyInstance,type InstanceBinding} from './placed.ts'
import {activateSheet,checkInstances,checkPageParts,pageParts,sheetScope,type LocalPart,type SheetBinding} from './sheet-readback.ts'
import {planSheets,type SheetInput,type SheetPage,type SheetPlan} from './sheets.ts'

export type SheetContext=LcedaContext & {pageUuid:string,schematicUuid:string,pcbUuid?:string}
export type SheetIO={
  read:(code:string)=>Promise<unknown>
  place:(page:SheetContext,args:Record<string,unknown>)=>Promise<unknown>
  record?:(name:string,data:unknown)=>void
  onCreated?:(pageUuid:string)=>void
  geometry?:typeof getPinGeometry,wire?:typeof drawWire,label?:typeof addNetLabel
}
type Placement=InstanceBinding & {lcsc:string,deviceName:string,designator:string,designatorWritten:boolean,
  placement:{x:number,y:number},pins:{number:string,name:string,side:string,at:number[]}[]}
type Branch={net:string,points:[number,number][]}
type Snapshot=Parameters<typeof auditSheet>[0]
type Drawing={input:SheetInput,plan:SheetPlan,binding:SheetBinding}

// Never infer intent from an ERC message. Bind every edit to the approved page, instance and pin.
function markUnused(page:SheetPage,bound:SheetBinding['pages'][number]){
  const expected=page.parts.map(({ref,pins})=>({ref,id:bound.instances![ref].componentId,numbers:pins.map(p=>p.number)}))
  return `
    const expected=${JSON.stringify(expected)},unused=${JSON.stringify(page.unused)};
    const api=eda.sch_PrimitiveComponent,number=p=>p.getState_PinNumber?.()??p.pinNumber;
    const marked=p=>p.getState_NoConnected?.()??p.noConnected;
    const inspect=async()=>{
      await authorized();await guard();
      if((await eda.sch_PrimitiveWire.getAll()).length)throw Error('busy');
      const parts=await api.getAll('part'),pins=new Map();
      if(parts.length!==expected.length)throw Error('part');
      for(const {ref,id,numbers} of expected){
        if(!parts.some(p=>(p.getState_PrimitiveId?.()??p.primitiveId)===id&&(p.getState_Designator?.()??p.designator)===ref))throw Error('part');
        const actual=await api.getAllPinsByPrimitiveId(id);
        if(actual.length!==numbers.length)throw Error('pins');
        for(const p of actual){
          const key=ref+'.'+number(p);
          if(!numbers.includes(number(p))||pins.has(key)||typeof marked(p)!=='boolean')throw Error('pin');
          pins.set(key,p);
        }
      }
      await guard();return pins;
    };
    const before=await inspect();
    if([...before.values()].some(marked)||!unused.every(key=>before.has(key)))throw Error('unexpected NC');
    for(const key of unused){
      await authorized();await guard();
      const edit=before.get(key).toAsync();edit.setState_NoConnected(true);await edit.done();await guard();
    }
    const after=unused.length?await inspect():before;
    return [...after].filter(([,pin])=>marked(pin)).map(([key])=>key);`
}

// One named branch per pin. A single-pin page projection is valid only after global binding.
function branches(page:SheetPage,pins:LayoutPin[],obstacles:Obstacle[]):Branch[]{
  const byPin=new Map(pins.map(p=>[p.ref,p]))
  const nets=page.nets.flatMap(n=>n.pins.map(key=>({name:n.name,pins:[byPin.get(key)!]})))
  const layout=planSchematicLayout(nets,pins,obstacles,[],page.area)
  assert(layout.ok&&layout.layouts.length===nets.length&&nets.length>0)
  return layout.layouts.map(({net,trunk,drops,stub,labelAt})=>{
    assert(!trunk&&drops.length<=1&&stub)
    assert.deepEqual(labelAt,stub[0])
    return {net,points:drops.length?[...stub,drops[0][1]]:stub}
  })
}

/** The owner supplies a new project with one active page. Saving, reopening and closing stay with the owner. */
export async function drawSheets(request:Omit<SheetInput,'frame'>,first:SheetContext,io:SheetIO):Promise<Gate<Drawing>>{
  let stage='/sheets/input'
  try{
    const {read,record,place,geometry=getPinGeometry,wire=drawWire,label=addNetLabel}=io
    ;({request,first}=structuredClone({request,first}))
    const {sessionId,projectId,schematicUuid,schematicName}=first
    assert([sessionId,projectId,schematicUuid,schematicName,first.pageUuid,first.pageName].every(s=>s.trim()))
    const design=lockDesign(request.design)
    const binding:SheetBinding={projectId,schematicUuid,schematicName,pcbUuid:first.pcbUuid,pages:[]}
    const pending=(ctx:SheetContext)=>({id:'',pageUuid:ctx.pageUuid,pageName:ctx.pageName,instances:{},
      intent:{area:{minX:0,minY:0,maxX:0,maxY:0},partCount:0,expectedLabels:[],expectedRoutes:[]}})
    binding.pages.push(pending(first))
    const guard=(ctx:SheetContext)=>sheetScope(binding)+pageGuard(ctx)+'await guard();'
    const check=async(ctx:SheetContext)=>assert(await read(guard(ctx)+'return true;')===true)
    const snapshot=async(ctx:SheetContext)=>await read(sheetProbe(projectId,ctx.pageUuid,true)) as Snapshot
    const empty=async(ctx:SheetContext)=>{
      const s=await snapshot(ctx)
      assert(s.partCount===0&&s.wireCount===0)
      return s.frame
    }
    stage='/sheets/first'
    await check(first)
    const input={...request,design,frame:await empty(first)}
    const result=planSheets(input)
    if(!result.ok)return result
    const plan=result.value
    assert(plan.pages.every(page=>page.nets.length))
    record?.('sheets-plan',plan)
    const contexts=[first]
    for(const [i,page] of plan.pages.entries()){
      if(i){
        stage='/sheets/'+page.id+'/create'
        record?.('intent-create-'+page.id,{projectId,schematicUuid})
        const next=await read(`${guard(contexts[i-1])}
          const u=await eda.dmt_Schematic.createSchematicPage(${JSON.stringify(schematicUuid)});
          if(!u||!await sameProject()||await eda.dmt_Project.waitForReady(${JSON.stringify(projectId)},20000)!==true||!await sameProject())return null;
          const info=await eda.dmt_Schematic.getSchematicPageInfo(u);
          if(!await sameProject()||info?.uuid!==u||info.parentSchematicUuid!==${JSON.stringify(schematicUuid)})return null;
          return {pageUuid:u,pageName:info.name};`) as {pageUuid:string,pageName:string}
        assert(next.pageUuid.trim()&&next.pageName.trim()&&!contexts.some(c=>c.pageUuid===next.pageUuid||c.pageName===next.pageName))
        const ctx={...first,...next}
        contexts.push(ctx);binding.pages.push(pending(ctx))
        io.onCreated?.(next.pageUuid)
        record?.('created-'+page.id,next)
        assert(await read(activateSheet(binding,ctx.pageUuid))===true)
        assert.deepEqual(await empty(ctx),input.frame)
      }
      Object.assign(binding.pages[i],{id:page.id})
      Object.assign(binding.pages[i].intent,{area:page.area,partCount:page.parts.length})
    }

    const actual:LocalPart[]=[],routes:Branch[][]=[]
    for(const [i,page] of plan.pages.entries()){
      const ctx=contexts[i],bound=binding.pages[i],placed=new Map<string,Placement>()
      stage='/sheets/'+page.id+'/place'
      assert(await read(activateSheet(binding,ctx.pageUuid))===true)
      assert.deepEqual(await empty(ctx),input.frame)
      for(const {ref,x,y} of page.parts){
        const d=design.library.get(ref)!
        const args={lcsc:d.lcsc,selectedName:d.mpn,designator:ref,x,y,frozen:frozenIds(d)}
        await check(ctx)
        const r=structuredClone(await place({...ctx},args)) as Placement
        const {componentId,frozen,instance}=r
        const receipt={componentId,frozen,instance}
        assert(r.designatorWritten&&r.designator===ref&&r.lcsc===d.lcsc&&r.deviceName===d.mpn)
        assert(r.placement.x===x&&r.placement.y===y&&verifyInstance(componentId,instance,d,receipt))
        bound.instances![ref]=receipt
        placed.set(ref,r)
      }
      stage='/sheets/'+page.id+'/geometry'
      const snapshotPlaced=await snapshot(ctx)
      auditSheet(snapshotPlaced,page.area,page.parts.length,[],[])
      const devices=await read(guard(ctx)+pageParts+'return parts;') as LocalPart[]
      checkPageParts(input,page,bound,devices)
      const pins:LayoutPin[]=[],obstacles:Obstacle[]=[]
      for(const {ref,id,pins:physical} of devices){
        const reported=placed.get(ref)!.pins,geom=await geometry(ctx,id)
        assert(geom.length===physical.length&&reported.length===physical.length&&new Set(geom.map(g=>g.pinNumber)).size===geom.length)
        const body=geom.find(p=>p.bodyBBox)?.bodyBBox
        const obstacle=body?{designator:ref,...body}:boxFromPins(ref,geom)
        assert(obstacle);obstacles.push(obstacle)
        for(const g of geom){
          const r=reported.find(p=>p.number===g.pinNumber),p=physical.find(p=>p.number===g.pinNumber)
          assert(r&&p&&p.name===g.pinName&&r.name===g.pinName&&g.side===r.side&&['top','bottom','left','right'].includes(g.side))
          assert(p.x===g.x&&p.y===g.y&&g.x>=page.area.minX&&g.x<=page.area.maxX&&g.y>=page.area.minY&&g.y<=page.area.maxY)
          assert.deepEqual(r.at,[g.x,g.y]);pins.push({ref:ref+'.'+g.pinNumber,geom:g})
        }
      }
      actual.push(...devices)
      routes.push(branches(page,pins,obstacles))
    }
    stage='/sheets/bind'
    checkInstances(plan,binding)
    bindPins(design,actual)
    for(const [i,page] of plan.pages.entries()){
      const ctx=contexts[i],{intent}=binding.pages[i]
      stage='/sheets/'+page.id+'/nc'
      assert(await read(activateSheet(binding,ctx.pageUuid))===true)
      auditSheet(await snapshot(ctx),page.area,page.parts.length,[],[])
      record?.('intent-nc-'+page.id,{pageUuid:ctx.pageUuid,unused:page.unused})
      const marked=await read(guard(ctx)+markUnused(page,binding.pages[i])) as string[]
      assert.deepEqual(marked.sort(),[...page.unused].sort())
      record?.('nc-'+page.id,{pageUuid:ctx.pageUuid,marked})
      stage='/sheets/'+page.id+'/wire'
      record?.('intent-wire-'+page.id,{pageUuid:ctx.pageUuid,routes:routes[i]})
      const receipts=[]
      for(const {net,points} of routes[i]){
        intent.expectedRoutes.push(routeKey(net,points.map(([x,y])=>({x,y}))))
        intent.expectedLabels.push(net)
        const {wireId}=await wire(ctx,points,net,true)
        assert(wireId);await check(ctx)
        const labelId=await label(ctx,...points[0],net)
        assert(labelId);receipts.push({wireId,labelId})
      }
      const after=await snapshot(ctx)
      record?.('wired-'+page.id,{receipts,after})
      auditSheet(after,page.area,page.parts.length,intent.expectedLabels,intent.expectedRoutes)
    }
    await check(contexts.at(-1)!)
    return {ok:true,value:{input,plan,binding},warnings:[]}
  }catch{return reject('SHEET_DRAW_FAILED',stage,'operator','建页、器件绑定或支线未核实，请检查本机回执，勿重复写入')}
}
