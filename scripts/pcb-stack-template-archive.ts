/** Offline only. Read the 4.1 streaming ZIP and the store-only copy without extracting files. */
import assert from 'node:assert/strict'
import {crc32,inflateRawSync} from 'node:zlib'
import {planStackChanges} from '../src/agents/research/pcb-stack-source.ts'
import {listZipEntries,sniffImage} from '../src/lceda/zip-image.ts'
import {buildZip} from '../src/lib/eprj3/epro2.ts'
import {parseRecord,TicketClock} from '../src/lib/eprj3/record.ts'
import {checkStackDocument,stackShape} from './pcb-stack-probe.ts'
import type {readCoupon} from './pcb-stack-template.ts'

type Coupon=ReturnType<typeof readCoupon>
const utf=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}),limit=4*1024*1024

export function readTemplateArchive(b:Buffer){
  const end=b.length-22,files=new Map<string,Buffer>()
  assert(end>0&&b.length<=limit&&b.readUInt32LE(end)===0x06054b50&&!b.readUInt32LE(end+4)&&!b.readUInt16LE(end+20))
  const count=b.readUInt16LE(end+10),start=b.readUInt32LE(end+16)
  assert([2,4].includes(count)&&b.readUInt16LE(end+8)===count&&start+b.readUInt32LE(end+12)===end)
  let pos=start,offset=0,total=0
  for(const {name,method,compressedSize:size,uncompressedSize:length,offset:p} of listZipEntries(b)){
    total+=length
    assert(total<=limit&&p===offset&&b.readUInt32LE(p)===0x04034b50&&b.readUInt32LE(pos)===0x02014b50)
    const flags=b.readUInt16LE(p+6),stream=flags===10&&method===8,len=b.readUInt16LE(p+26),data=p+30+len
    assert((stream||flags===2048&&method===0)&&flags===b.readUInt16LE(pos+8)&&method===b.readUInt16LE(p+8))
    assert(!b.readUInt16LE(p+28)&&!b.readUInt32LE(pos+30)&&!b.readUInt16LE(pos+34))
    assert(len===b.readUInt16LE(pos+28)&&utf.decode(b.subarray(p+30,data))===name&&!files.has(name))
    assert(/^(?:project2\.json|stack-probe-[a-f\d]{8}-[a-f\d]{3}\.epru|IMAGE\/(?:[a-f\d]{16}\.webp)?)$/.test(name))
    const tail=data+size,crc=b.readUInt32LE(pos+16),fields=b.subarray(pos+16,pos+28)
    if(stream){
      assert(!b.subarray(p+14,p+26).some(Boolean)&&b.readUInt32LE(tail)===0x08074b50)
      assert(fields.equals(b.subarray(tail+4,tail+16)))
    }else assert(fields.equals(b.subarray(p+14,p+26)))
    offset=tail+(stream?16:0);pos+=46+len
    assert(offset<=start&&pos<=end)
    const raw=b.subarray(data,tail),bytes=stream?inflateRawSync(raw,{maxOutputLength:length||1}):raw
    assert(bytes.length===length&&crc32(bytes)===crc)
    if(name==='IMAGE/')assert(!length)
    else if(name.endsWith('.webp'))assert(sniffImage(bytes)==='webp')
    else assert(length&&utf.decode(bytes))
    files.set(name,bytes)
  }
  const names=[...files.keys()]
  assert(offset===start&&pos===end&&files.size===count&&files.has('project2.json')&&names.filter(n=>n.endsWith('.epru')).length===1)
  if(count===4)assert(files.has('IMAGE/')&&names.some(n=>n.endsWith('.webp')))
  return files
}

function records(text:string){
  const lines=text.split('\n')
  return lines.map((line,i)=>{
    const r=parseRecord(line)
    assert(r&&Number.isSafeInteger(r.head.ticket)&&r.head.ticket>=0)
    assert(line===JSON.stringify(r.head)+'||'+JSON.stringify(r.payload)+(i===lines.length-1?'':'|'))
    return {line,head:r.head,p:r.payload as Record<string,unknown>}
  })
}
type Row=ReturnType<typeof records>[number]
const one=(rows:Row[],type:string)=>{
  const matches=rows.filter(r=>r.head.type===type);assert(matches.length===1);return matches[0]
}
const allowed:Record<string,string[]>={
  SYMBOL:['CANVAS','PART','ELE_PLACEHOLDER','ATTR','META','OBJ','TABLE'],DEVICE:['META'],BOARD:['META'],SCH:['META'],
  SCH_PAGE:['META','COMPONENT','ATTR'],CONFIG:['UNIVERSAL','META'],PANEL:['META'],BLOB:['BLOB'],
  PCB:['META','PRIMITIVE','CANVAS','LAYER','LAYER_PHYS','ACTIVE_LAYER','RULE_TEMPLATE','RULE','SILK_OPTS','D3_ATTRIBUTE','PREFERENCE','PANELIZE']
}

// A blank project still contains the default A4 drawing frame, its device, symbol and image.
function blankPcb(rows:Row[],board:Coupon['board']){
  const docs=new Map<string,{id:string,items:Row[]}>(),ids=new Set<string>()
  let type=''
  for(const r of rows){
    if(r.head.type==='DOCHEAD'){
      const {docType,uuid}=r.p
      assert(typeof docType==='string'&&Object.hasOwn(allowed,docType)&&!docs.has(docType))
      assert(typeof uuid==='string'&&uuid&&!ids.has(uuid))
      if(!['CONFIG','PANEL','BLOB'].includes(docType))assert(/^[a-f\d]{16}$/.test(uuid))
      ids.add(uuid);type=docType;docs.set(type,{id:uuid,items:[]})
    }else{
      assert(allowed[type]?.includes(r.head.type));docs.get(type)!.items.push(r)
    }
  }
  assert(docs.size===Object.keys(allowed).length)
  for(const [key,{items}] of docs){
    assert(new Set(items.map(r=>r.head.id??r.head.type)).size===items.length)
    one(items,key==='BLOB'?'BLOB':'META')
  }
  const pcb=docs.get('PCB')!,sheet=docs.get('SCH_PAGE')!,sch=docs.get('SCH')!,bond=docs.get('BOARD')!
  assert(pcb.id===board.pcbUuid&&sheet.id===board.pageUuid&&sch.id===board.schematicUuid)
  assert(one(sheet.items,'META').p.schematic===sch.id&&[pcb,sch].every(d=>one(d.items,'META').p.board===bond.id))
  const device=docs.get('DEVICE')!,symbol=docs.get('SYMBOL')!,meta=one(device.items,'META').p
  const frame=one(sheet.items,'COMPONENT').p,name=JSON.parse((frame.attrs as {DeviceName:string}).DeviceName)
  assert(name.name==='Drawing-Symbol_A4'&&name.uuid===device.id&&meta.title===name.name&&
    (meta.attributes as {Symbol:string}).Symbol===symbol.id&&frame.partId&&frame.partId===one(symbol.items,'PART').head.id)
  return pcb.items
}

const key=(r:Row)=>r.head.id??r.head.type
function layerId(r:Row){
  const id=JSON.parse(r.head.id!)[1]
  assert(Number.isSafeInteger(id)&&r.head.id===JSON.stringify([r.head.type,id]))
  return id as number
}

// The SDK materializes zero for these two null properties on layers without a material.
function physical(r:Row){
  const p={...r.p}
  if([3,7,1,2,8,4].includes(layerId(r))&&p.material===null&&p.permittivity===null&&p.lossTangent===null){
    p.permittivity=0;p.lossTangent=0
  }
  return JSON.stringify(r.head)+'||'+JSON.stringify(p)+'|'
}

function checkPcb(pcb:Row[],sdk:Row[],shape:ReturnType<typeof stackShape>){
  for(const rows of [pcb,sdk]){
    assert(new Set(rows.map(key)).size===rows.length&&new Set(rows.map(r=>r.head.ticket)).size===rows.length)
    assert(rows.every(r=>allowed.PCB.includes(r.head.type)))
    assert(rows.filter(r=>r.head.type==='RULE').length===16);one(rows,'RULE_TEMPLATE')
    for(const r of rows.filter(r=>r.head.type==='PRIMITIVE')){
      assert(JSON.parse(r.head.id!)[0]==='PRIMITIVE'&&Object.keys(r.p).every(k=>['display','pick','transparency','viewMode','color'].includes(k)))
    }
  }
  const stable=(rows:Row[])=>new Map(rows.filter(r=>!['META','PRIMITIVE','LAYER','LAYER_PHYS'].includes(r.head.type))
    .map(r=>[key(r),{type:r.head.type,p:r.p}]))
  assert.deepEqual(stable(pcb),stable(sdk))
  const layers=(rows:Row[])=>rows.filter(r=>r.head.type==='LAYER'),original=layers(pcb),all=layers(sdk)
  const ids=[...Array.from({length:59},(_,i)=>i+1),...shape.media]
  assert.deepEqual(original.map(layerId),ids.slice(0,60));assert.deepEqual(all.map(layerId),ids)
  const view=({inactiveTransparency,inactiveColor,...rest}:Row['p'])=>rest
  for(const [i,r] of all.entries()){
    const id=layerId(r),p=r.p;assert(p.layerId===id)
    if(i<original.length)assert.deepEqual(view(original[i].p),view(p))
    if(id===1||id===2)assert(p.use===true&&p.layerType===(id===1?'TOP':'BOTTOM'))
    if(id>=15&&id<=44)assert(p.layerType==='SIGNAL'&&p.use===shape.ids.includes(id))
    if(id>=361){
      assert(p.layerType==='SUBSTRATE'&&p.layerName==='Dielectric'+(id-360)&&p.use===false&&p.show===false&&p.locked===false)
      assert.deepEqual(p,{...all[59].p,layerId:id,layerName:p.layerName})
    }
  }
  return all.slice(original.length)
}

/** Reconstruct only the missing layer definitions and the approved physical rows on an independent copy. */
export function copyTemplate(coupon:Coupon,source:string,archive:Buffer){
  const {input,reading,name,board}=coupon,entry=name+'.epru',files=readTemplateArchive(archive)
  const project=JSON.parse(utf.decode(files.get('project2.json')!))
  assert(files.size===4&&files.has(entry)&&project.title===name&&project.cbb_project===false&&project.editorVersion==='4.1.128')
  checkStackDocument(source,board.pcbUuid,()=>{})
  const sdk=records(source.slice(source.indexOf('\n')+1)),rows=records(utf.decode(files.get(entry)!))
  const shape=stackShape(input),pcb=blankPcb(rows,board),extra=checkPcb(pcb,sdk,shape)
  const physicalRows=(items:Row[])=>items.filter(r=>r.head.type==='LAYER_PHYS')
  const original=physicalRows(pcb),all=physicalRows(sdk)
  assert.deepEqual(all.map(r=>r.line),reading.phys)
  assert.deepEqual(all.map(layerId),shape.physical)
  assert.deepEqual(original.map(layerId),[3,7,5,1,361,2,6,8,4])
  for(const r of original)assert.deepEqual(parseRecord(physical(r))!.payload,all.find(a=>layerId(a)===layerId(r))!.p)
  const plan=planStackChanges(input,reading);assert(plan.ok)
  const {changes,expected}=plan.value
  assert.deepEqual(changes.map(c=>c.layerId),shape.middle)
  const clock=new TicketClock();for(const r of rows)clock.observe(r.head.ticket)
  assert(Number.isSafeInteger(clock.peek()+extra.length+changes.length-1))
  const add=(line:string)=>{
    const r=parseRecord(line)!;return JSON.stringify({...r.head,ticket:clock.next()})+'||'+JSON.stringify(r.payload)+'|'
  }
  const anchor=one(pcb.filter(r=>r.head.type==='LAYER'&&layerId(r)===361),'LAYER')
  const patched=rows.flatMap(r=>{
    if(r===anchor)return [r.line,...extra.map(a=>add(a.line))]
    if(r===original[4])return [JSON.stringify(r.head)+'||'+JSON.stringify(parseRecord(changes[0].after)!.payload)+'|',
      ...changes.slice(1).map(c=>add(c.after))]
    return [r.line]
  }).join('\n')
  const bytes=buildZip([...files].map(([name,data])=>({name,data:name===entry?Buffer.from(patched):data})))
  const result=readTemplateArchive(bytes)
  for(const [name,data] of files)assert(result.get(name)?.equals(name===entry?Buffer.from(patched):data))
  const checked=blankPcb(records(utf.decode(result.get(entry)!)),board),phys=physicalRows(checked)
  assert.deepEqual(phys.map(layerId),all.map(layerId))
  assert.deepEqual(checked.filter(r=>r.head.type==='LAYER').map(layerId),sdk.filter(r=>r.head.type==='LAYER').map(layerId))
  const verified=planStackChanges(input,{phys:phys.map(physical),stack:expected})
  assert(verified.ok&&!verified.value.changes.length)
  return bytes
}
