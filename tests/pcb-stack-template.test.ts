import assert from 'node:assert/strict'
import test from 'node:test'
import {deflateRawSync} from 'node:zlib'
import {buildEpro2,buildProject2Json,buildZip} from '../src/lib/eprj3/epro2.ts'
import {parseRecord} from '../src/lib/eprj3/record.ts'
import {copyTemplate,readTemplateArchive} from '../scripts/pcb-stack-template-archive.ts'
import type {LibrarySession} from '../src/agents/research/library-session.ts'
import type {StackInput} from '../src/agents/research/pcb-stack.ts'
import {captureTemplate,readCoupon,templateSource} from '../scripts/pcb-stack-template.ts'
import {seedFixture} from './research-pcb-stack-seed-fixture.ts'

function fixture(fault='',n:4|6|8=4){
  const projectId='a'.repeat(32),pcbUuid='b'.repeat(16),pageUuid='c'.repeat(16),schematicUuid='d'.repeat(16)
  const name='stack-probe-12345678-ab1',sessionId='reopened',events:string[]=[],files=new Map<string,unknown>()
  const input:StackInput={profile:'JLC04161H-7628',ground:'GND',roles:[{kind:'signal',reference:2},{kind:'ground'},
    {kind:'ground'},{kind:'signal',reference:3}],rules:{via:'through',finish:'ENIG',signalMil:10,powerMil:10,
      groundMil:10,clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:15,viaDiameterMil:30}}
  const seed=seedFixture(n).seed
  if(n!==4)Object.assign(input,seed.input)
  const core=seed.saved.stack.stackup.layers
  const types=['TOP_SILK','TOP_PASTE_MASK','TOP_SOLDER_MASK',...core.map(r=>r.layerType),'BOT_SOLDER_MASK','BOT_PASTE_MASK','BOT_SILK']
  const rows=[3,7,5,...core.map(r=>r.layerId),6,8,4].map((layerId,i)=>({layerId,layerType:types[i],
    kind:layerId>360?'dielectric':core.some(r=>r.layerId===layerId)?'copper':'other',material:null,
    thickness:1.378,permittivity:0,lossTangent:0,isKeepIsland:true,zIndex:1000+i}))
  const phys=rows.map(({layerId,layerType,kind,...p},i)=>JSON.stringify({type:'LAYER_PHYS',ticket:i+1,
    id:JSON.stringify(['LAYER_PHYS',layerId])})+'||'+JSON.stringify(p)+'|')
  const stack={count:n,layers:seed.saved.stack.layers,
    stackup:{unit:'mil',layers:rows,totalThickness:rows.length*1.378}}
  const opened={projectId,pcbUuid,pageUuid,schematicUuid,sessionId}
  const probe:Record<string,unknown>={'intent-create':{sessionId:'made',name},created:{sessionId:'made',projectId},
    'open-reopened':opened,'closed-reopened':{projectId,sessionId},factory:{input},reopened:{projectId,pcbUuid,sessionId,phys,stack}}
  const source=[`{"type":"DOCHEAD"}||{"docType":"PCB","client":"private","uuid":"${pcbUuid}","updateTime":1,"version":"1"}|`,...phys,''].join('\n')
  const archive=buildEpro2({title:name,epru:source}).buffer
  if(fault==='crc')archive[55]^=1
  let project='',active=''
  const occupied=(k:string)=>fault===k?[{}]:[]
  const eda={...Object.fromEntries(['Line','Via','Arc','Polyline','Pour','Poured','Fill','Region','Component','Pad',
    'String','Object','Image','Dimension','Attribute'].map(k=>['pcb_Primitive'+k,{getAll:()=>occupied(k)}])),
    sch_PrimitiveComponent:{getAll:occupied},sch_PrimitiveWire:{getAll:()=>occupied('Wire')},
    sys_Environment:{getUserInfo:()=>({ok:true})},dmt_Project:{getReadyState:()=>project?'ready':'notLoaded',
      getCurrentProjectInfo:()=>project?{uuid:project,name:fault==='name'?'user':name}:null,waitForReady:()=>true,
      openProject:(id:string)=>{project=id;return true}},
    dmt_Board:{getAllBoardsInfo:()=>[{schematic:{uuid:schematicUuid,page:[{uuid:pageUuid}]},pcb:{uuid:fault==='board'?'wrong':pcbUuid}}]},
    dmt_EditorControl:{openDocument:(id:string)=>{active=id},waitForDocumentReady:()=>true},
    dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:active,parentProjectUuid:project})},
    pcb_Layer:{getTheNumberOfCopperLayers:()=>n,getAllLayers:()=>stack.layers,
      getStackup:()=>fault==='unit'?{...stack.stackup,unit:'mm'}:stack.stackup},
    sys_FileManager:{getDocumentSource:()=>fault==='drift'?source.replace('1.378','1.379'):source,
      getProjectFile:(base:string,password:unknown,format:string)=>{
        assert.equal(password,undefined);assert.equal(format,'epro2');events.push('export')
        if(fault==='denied')throw Error('private')
        if(fault==='missing')return undefined
        if(fault==='switched')project='unrelated'
        return {name:base+(fault==='format'?'.epro':'.epro2'),size:fault==='size'?archive.length+1:archive.length,
          arrayBuffer:()=>Uint8Array.from(archive).buffer}
      }}}
  const io:LibrarySession={list:async()=>[{sessionId:'user',status:'alive'}],open:async()=>{events.push('open');return fault==='reuse'?'user':'fresh'},
    invoke:async(_,code)=>{assert.doesNotMatch(code,/\.save\(|setDocumentSource|importProject|setTheNumberOfCopperLayers|\.create\(/)
      return Function('eda',`return (async()=>{${code}})()`)(eda)},
    close:async id=>{events.push('close');return {status:fault==='close'?'failed':'closed',sessionId:id}}}
  const target=()=>readCoupon(key=>probe[key])
  const run=()=>captureTemplate(target(),io,(key,data)=>{assert(!files.has(key));files.set(key,data)},
    b=>{events.push('archive');assert.deepEqual(b,archive)})
  return {events,files,probe,target,run}
}

test('缺失创建或关闭回执、错工程或未核对的物理表，在打开新窗口前拒绝',()=>{
  for(const key of ['intent-create','created','open-reopened','closed-reopened','factory','reopened']){
    const f=fixture();delete f.probe[key];assert.throws(f.target,key)
  }
  const f=fixture();f.probe.created={projectId:'e'.repeat(32),sessionId:'made'};assert.throws(f.target)
})

test('禁止复用会话、错名、串板、非空原理图与 PCB、物理表漂移或单位冲突时导出',async()=>{
  for(const fault of ['reuse','name','board','part','netflag','Wire','Via','Pad','Component','drift','unit']){
    const f=fixture(fault);await assert.rejects(f.run(),fault);assert(!f.events.includes('export'),fault)
    assert(!f.events.includes('archive')&&f.files.has('stopped'));if(fault==='reuse')assert(!f.events.includes('close'))
  }
})

test('下载权限、缺包、错格式、错长度、身份变化、包损坏和关闭失败均不重试，错误不带原文',async()=>{
  for(const fault of ['denied','missing','format','size','switched','crc','close']){
    const f=fixture(fault);await assert.rejects(f.run(),fault);assert.equal(f.events.filter(e=>e==='export').length,1)
    if(fault!=='crc'&&fault!=='close')assert(!f.events.includes('archive'))
    if(fault==='switched')assert(!f.events.includes('close'))
    assert(f.files.has('stopped')&&!f.files.has('summary')&&!JSON.stringify([...f.files]).includes('private'))
  }
})

test('只读导出独立试片，保留原包、源行和 SDK 并正常关闭，不声称导入或厂值通过',async()=>{
  const f=fixture(),summary=await f.run()
  assert.deepEqual(f.events,['open','export','archive','close'])
  assert.match(summary.sha256,/^[a-f\d]{64}$/);assert.equal(summary.verified,false)
  assert.equal(summary.imported,false);assert.equal(summary.deliverable,false)
  assert(f.files.has('reading')&&f.files.has('closed')&&f.files.has('summary'))
  assert(!JSON.stringify([...f.files]).includes('private'))
})

// 4.1 writes a signed data descriptor after each raw DEFLATE stream, even for IMAGE/.
function streaming(entries:{name:string,data:Buffer}[]){
  const local:Buffer[]=[],index:Buffer[]=[];let offset=0
  for(const entry of entries){
    const stored=buildZip([entry]),pos=30+entry.name.length
    const header=stored.subarray(0,pos),central=stored.subarray(pos+entry.data.length,-22)
    const data=deflateRawSync(entry.data),desc=Buffer.alloc(16)
    desc.writeUInt32LE(0x08074b50);header.copy(desc,4,14,26);desc.writeUInt32LE(data.length,8)
    header.fill(0,14,26);header.writeUInt16LE(10,6);header.writeUInt16LE(8,8)
    central.writeUInt16LE(10,8);central.writeUInt16LE(8,10);central.writeUInt32LE(data.length,20);central.writeUInt32LE(offset,42)
    local.push(header,data,desc);index.push(central);offset+=pos+data.length+desc.length
  }
  const end=buildZip(entries).subarray(-22);end.writeUInt32LE(offset,16)
  return Buffer.concat([...local,...index,end])
}

function blank(n:4|6|8=4){
  const coupon=fixture('',n).target(),{name,board:{pcbUuid,schematicUuid,pageUuid},reading:{phys}}=coupon
  let ticket=100
  const row=(type:string,payload:unknown={},id?:string)=>JSON.stringify({type,ticket:++ticket,id})+'||'+JSON.stringify(payload)+'|'
  const doc=(docType:string,uuid:string)=>row('DOCHEAD',{docType,uuid})
  const board='e'.repeat(16),device='f'.repeat(16),symbol='0'.repeat(16),frame='Drawing-Symbol_A4'
  const layers=[...Array.from({length:59},(_,i)=>i+1),...Array.from({length:n-1},(_,i)=>361+i)].map(id=>row('LAYER',{
    layerId:id,layerName:id>360?'Dielectric'+(id-360):'L'+id,layerType:id>360?'SUBSTRATE':id===1?'TOP':id===2?'BOTTOM':'SIGNAL',
    use:id<=2||id>=15&&id<13+n,show:false,locked:false},JSON.stringify(['LAYER',id])))
  const rules=[row('RULE_TEMPLATE',{active:'default'}),...Array.from({length:16},(_,i)=>row('RULE',{mm:0.2},'rule-'+i))]
  const source=[`{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"${pcbUuid}","client":"0123456789abcdef","updateTime":1,"version":"1"}|`,
    ...layers,...phys,...rules].join('\n').slice(0,-1)
  const lines=[doc('SYMBOL',symbol),row('PART',{},'frame'),row('META'),doc('DEVICE',device),row('META',{title:frame,attributes:{Symbol:symbol}}),
    doc('BOARD',board),row('META'),doc('SCH',schematicUuid),row('META',{board}),doc('SCH_PAGE',pageUuid),row('META',{schematic:schematicUuid}),
    row('COMPONENT',{partId:'frame',attrs:{DeviceName:JSON.stringify({name:frame,uuid:device})}}),doc('PCB',pcbUuid),row('META',{board}),
    ...layers.slice(0,60),...phys.slice(0,5),...phys.slice(-4),...rules,doc('CONFIG','cfg'),row('META'),doc('PANEL','panel'),row('META'),
    doc('BLOB','blob'),row('BLOB')]
  const text=lines.join('\n').slice(0,-1),entry=name+'.epru'
  const members=[{name:'IMAGE/',data:Buffer.alloc(0)},{name:'IMAGE/0000000000000001.webp',data:Buffer.from('RIFF0000WEBP\xff','latin1')},
    {name:'project2.json',data:Buffer.from(buildProject2Json({title:name,editorVersion:'4.1.128',epru:text}))}]
  const zip=(epru=text)=>streaming([...members,{name:entry,data:Buffer.from(epru)}])
  return {coupon,source,text,entry,members,zip,lines,layers,phys,rules,pcbUuid}
}

test('六八层只读导出后补足获批介质和物理行，拒绝缺定义、未启用内层、串版和介质错序',async()=>{
  for(const n of [6,8] as const){
    const f=fixture('',n);await f.run();assert.deepEqual(f.events,['open','export','archive','close'])
    const {coupon,source,zip,entry,layers,phys,text,lines}=blank(n)
    const original=zip(),bytes=copyTemplate(coupon,source,original)
    assert.deepEqual(copyTemplate(coupon,source,original),bytes)
    const records=readTemplateArchive(bytes).get(entry)!.toString().split('\n').map(l=>parseRecord(l)!)
    assert.equal(records.length,lines.length+3*(n-2))
    assert.equal(records.filter(r=>r.head.type==='LAYER').length,58+n)
    const table=records.filter(r=>r.head.type==='LAYER_PHYS')
    assert.equal(table.length,2*n+5)
    const expected=n===6?['PP 3313','Core','PP 2116','Core','PP 3313']:['PP 7628','Core','PP 7628','Core','PP 7628','Core','PP 7628']
    assert.deepEqual(table.filter(r=>JSON.parse(r.head.id!)[1]>=361).map(r=>(r.payload as {material:string}).material),expected)
    for(const broken of [source.replace(layers.at(-1)!+'\n',''),source.replace(phys[6],phys[8])])assert.throws(()=>copyTemplate(coupon,broken,original))
    const last=layers[12+n-1],bad=last.replace('"use":true','"use":false')
    assert.throws(()=>copyTemplate(coupon,source.replace(last,bad),zip(text.replace(last,bad))))
    assert.throws(()=>copyTemplate(blank(n===6?8:6).coupon,source,original))
  }
})

test('流式导出包检查压缩描述符、CRC、路径、重复成员和压缩大小，拒绝虚构文件',()=>{
  const {zip,members}=blank(),original=zip()
  for(const pos of [original.indexOf(Buffer.from('504b0708','hex'))+4,original.length-6,original.length-2,0]){
    const broken=Buffer.from(original);broken[pos]^=1;assert.throws(()=>readTemplateArchive(broken))
  }
  for(const name of ['../other','IMAGE/','script.js'])assert.throws(()=>readTemplateArchive(buildZip([...members,{name,data:Buffer.alloc(0)}])))
  assert.equal(readTemplateArchive(original).size,4)
})

test('错工程、非空、属性篡改、板规漂移、重复号、缺物理行与失配的 SDK 定义均不制作副本',()=>{
  const {source,text,zip,coupon,layers,phys,rules,pcbUuid}=blank()
  for(const broken of [text.replace(pcbUuid,'1'.repeat(16)),text.replace('Drawing-Symbol_A4','part'),text.replace('"PART"','"WIRE"'),
    text.replace('"RULE_TEMPLATE"','"PAD"'),text.replace('"mm":0.2','"mm":0.3'),text.replace(rules[1],rules[2]),
    text.replace(layers[14],layers[14].replace('"use":true','"use":false')),text.replace(phys[4],phys[4].replace('1.378','1.379')),
    text.replace(phys[2]+'\n',''),text.replace(phys[4],phys[2]),text.replace(/"ticket":\d+/, '"ticket":1,"ticket":2')]){
    assert.notEqual(broken,text);assert.throws(()=>copyTemplate(coupon,source,zip(broken)))
  }
  for(const bad of [source.replace(pcbUuid,'2'.repeat(16)),source.replace('Dielectric3','unknown'),source.replace(phys[6]+'\n',''),
    source.replace(layers[60],layers[60].replace('SUBSTRATE','SIGNAL')),source.replace('"mm":0.2','"mm":0.3')]){
    assert.notEqual(bad,source);assert.throws(()=>copyTemplate(coupon,bad,zip()))
  }
})

test('只修正获批介质和物理行，包内原图、板规、元数据与其他记录均原样保留，生成可重现',()=>{
  const {coupon,source,zip,members,entry,lines,phys}=blank(),original=zip(),saved=Buffer.from(original)
  const bytes=copyTemplate(coupon,source,original),files=readTemplateArchive(bytes)
  assert.deepEqual(saved,original);assert.deepEqual(copyTemplate(coupon,source,original),bytes)
  for(const {name,data} of members)assert.deepEqual(files.get(name),data)
  const patched=files.get(entry)!.toString().split('\n'),records=patched.map(l=>parseRecord(l)!)
  assert.equal(patched.length,lines.length+6)
  assert.deepEqual(lines.slice(0,-1).filter(l=>!patched.includes(l)),[phys[4]])
  assert.equal(records.filter(r=>r.head.type==='LAYER').length,62)
  const physical=records.filter(r=>r.head.type==='LAYER_PHYS')
  assert.deepEqual(physical.map(r=>JSON.parse(r.head.id!)[1]),[3,7,5,1,361,15,362,16,363,2,6,8,4])
  assert.deepEqual(physical.slice(4,9).map(r=>(r.payload as {thickness:number}).thickness),[8.283,0.598,41.929,0.598,8.283])
  assert.throws(()=>copyTemplate(coupon,source,bytes))
})

test('导出和两次只读必须与重开回执属于同一块板，拒绝串会话、缺关闭或两读之间板规变化',()=>{
  const {coupon,source}=blank(),{board,reading:{stack,phys}}=coupon,{projectId,pcbUuid}=board
  const sessionId='export',opened={projectId,sessionId},id={projectId,pcbUuid},pair={...id,sessionId:'probe',stack,phys}
  const next=source.replace('"updateTime":1,"version":"1"','"updateTime":2,"version":"2"')
  const saved={...board,sessionId,stack,phys,sourceSha256:'b'.repeat(64)}
  const archive:Record<string,unknown>={'intent-reopen':opened,closed:opened,'intent-export':{...opened,pcbUuid,format:'epro2'},reading:saved}
  const sdk:Record<string,unknown>={intent:id,closed:{projectId},first:{...pair,source},second:{...pair,source:next}}
  const check=(a=archive,b=sdk)=>templateSource(coupon,key=>a[key],key=>b[key])
  for(const bad of [{...archive,closed:null},{...archive,reading:{...saved,pcbUuid:'other'}},{...archive,reading:{...saved,phys:[]}},
    {...archive,'intent-export':{...opened,pcbUuid,format:'epro'}}])assert.throws(()=>check(bad))
  for(const bad of [{...sdk,closed:null},{...sdk,first:{...pair,source,sessionId}},{...sdk,second:{...pair,source:next.replace('0.2','0.3')}},
    {...sdk,first:{...pair,source,stack:{}}},{...sdk,second:{...pair,source:next,projectId:'other'}}])assert.throws(()=>check(archive,bad))
  assert.equal(check(),next)
})
