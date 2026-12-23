import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,renameSync,writeFileSync} from 'node:fs'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {crc32,inflateRawSync} from 'node:zlib'
import {verifyFabFiles,type FabKind} from '../../agent/delivery.ts'
import type {VerifiedFile} from '../../agent/workflow-state.ts'
import {listZipEntries} from '../../lceda/zip-image.ts'
import {reject,type Gate} from './fact.ts'
import {checkSingleEnded,pairFailure,readSingleEnded} from './pcb-differential.ts'
import {compareGerber} from './pcb-fabrication-copper.ts'
import {compareBom,comparePick} from './pcb-fabrication-parts.ts'
import {measureFootprints,readMasks,type MaskSource} from './pcb-masks.ts'
import {verifyPlacement} from './pcb-placement.ts'
import {verifyGround,type GroundedBoard} from './pcb-pour.ts'
import {readGroundedPcb} from './pcb-pour-run.ts'
import {verifyRoutes} from './pcb-route.ts'
import {pcbScope,type PcbPart,type PcbTarget} from './pcb-transfer.ts'

const names={gerber:'gerber.zip',bom:'bom.xlsx',pickplace:'pick-and-place.csv'}
const kinds=Object.keys(names) as FabKind[],limit=4*1024*1024
type Bytes=Record<FabKind,Buffer>
export type FabIO<B>={read:(code:string)=>Promise<unknown>,record:(name:string,data:unknown)=>void,onReopened?:(board:B)=>void}
export type FabReview<F>=(bytes:Bytes,dir:string,masks:MaskSource)=>Gate<F>
export type Fabrication={projectId:string,schematicUuid:string,pcbUuid:string,routeSha256:string,maskSha256:string,files:VerifiedFile[],
  layers:number[],parts:number,pads:number,lines:number,vias:number,stitches:number,drills:number,chords:number}
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex')
const fail=(stage:string)=>reject('FABRICATION_UNVERIFIED','/pcb/fab/'+stage,'operator','导出、工程或制造文件与核准证据不符，禁止交付')

// No extraction. Require the same file names, sizes and CRC in both directories, with bounded inflation.
export function readFabArchive(b:Buffer){
  const entries=listZipEntries(b),end=b.length-22,files=new Map<string,string>(),names=new Set<string>()
  assert(b.length<=limit&&entries.length>0&&entries.length<=128&&b.readUInt32LE(end)===0x06054b50&&b.readUInt16LE(end+20)===0)
  assert(!b.readUInt32LE(end+4)&&b.readUInt16LE(end+8)===entries.length&&b.readUInt16LE(end+10)===entries.length)
  const start=b.readUInt32LE(end+16)
  let pos=start,offset=0,total=0
  const utf=new TextDecoder('utf-8',{fatal:true})
  for(const {name,method,compressedSize:size,uncompressedSize:length,offset:p} of entries){
    total+=length
    assert(total<=8*limit&&length<=limit&&p===offset&&b.readUInt32LE(p)===0x04034b50&&[0,8].includes(method))
    const flags=b.readUInt16LE(p+6),crc=b.readUInt32LE(p+14),len=b.readUInt16LE(p+26),data=p+30+len+b.readUInt16LE(p+28)
    assert([0,2048].includes(flags)&&flags===b.readUInt16LE(pos+8)&&method===b.readUInt16LE(p+8))
    assert(crc===b.readUInt32LE(pos+16)&&size===b.readUInt32LE(p+18)&&length===b.readUInt32LE(p+22))
    assert(len===b.readUInt16LE(pos+28)&&utf.decode(b.subarray(p+30,p+30+len))===name&&name.length&&name.length<=255)
    assert(!names.has(name.toLowerCase())&&!/[\\:\x00-\x1f]|^\/|(?:^|\/)\.\.?(?:\/|$)|[. ]$/.test(name))
    names.add(name.toLowerCase())
    pos+=46+len+b.readUInt16LE(pos+30)+b.readUInt16LE(pos+32);offset=data+size
    assert(offset<=start&&pos<=end)
    const compressed=b.subarray(data,offset),bytes=method===8?inflateRawSync(compressed,{maxOutputLength:length||1}):compressed
    assert(bytes.length===length&&crc32(bytes)===crc)
    if(name.endsWith('/'))assert(!length)
    else files.set(name,utf.decode(bytes))
  }
  assert(pos===end&&offset===start&&start+b.readUInt32LE(end+12)===end)
  return files
}

function directory(dir:string){
  const root=resolve(dir),rel=relative(resolve(import.meta.dirname,'../../..'),root)
  assert(dir.trim()&&!root.startsWith('\\\\')&&(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)))
  assert(realpathSync(root)===root&&lstatSync(root).isDirectory())
  return root
}

function readBundle(dir:string):Bytes{
  const fab=directory(dir),bytes={} as Bytes
  assert.deepEqual(readdirSync(fab).sort(),Object.values(names).sort())
  for(const kind of kinds){
    const path=join(fab,names[kind]),s=lstatSync(path)
    assert(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=limit&&realpathSync(path)===path)
    bytes[kind]=readFileSync(path)
  }
  return bytes
}

type Board=Pick<GroundedBoard,'placed'>
type Metrics=Pick<Fabrication,'layers'|'lines'|'vias'|'stitches'|'drills'|'chords'>
export function finishFabrication(target:PcbTarget,board:Board,bytes:Bytes,dir:string,masks:MaskSource,
  titles:Map<string,string>,measured:PcbPart[],metrics:Metrics):Gate<Fabrication>{
  let stage='bom'
  try{
    const {projectId,schematicUuid,pcbUuid,parts}=board.placed.placement.snapshot
    assert.deepEqual(compareBom(readFabArchive(bytes.bom),target,parts),titles)
    stage='pickplace'
    comparePick(bytes.pickplace,target,measured,titles)
    const files=kinds.map(kind=>({kind,path:join(dir,'build','fab',names[kind]),bytes:bytes[kind].length,sha256:sha(bytes[kind])}))
    return {ok:true,value:{projectId,schematicUuid,pcbUuid,routeSha256:sha(JSON.stringify(board)),maskSha256:sha(JSON.stringify(masks)),files,
      parts:parts.length,pads:parts.flatMap(p=>p.pads).length,...metrics},warnings:[]}
  }catch{return fail(stage)}
}

function review(target:PcbTarget,board:GroundedBoard,bytes:Bytes,dir:string,masks:MaskSource):Gate<Fabrication>{
  let path='design'
  try{
    assert(target.stack===undefined)
    const {placed:{request,placement},lines,vias,rules,route}=board,{snapshot}=placement
    const {parts,projectId,schematicUuid,pcbUuid}=snapshot
    const signals=checkSingleEnded(target.input.design.compiled)
    if(!signals.ok)return signals
    assert(projectId===target.binding.projectId&&schematicUuid===target.binding.schematicUuid&&pcbUuid===target.pcbUuid)
    assert(target.binding.pcbUuid===undefined||target.binding.pcbUuid===pcbUuid)
    assert(board.placed.ids.length===parts.length&&new Set(board.placed.ids.map(([,id])=>id)).size===parts.length)
    assert.deepEqual(Object.fromEntries(board.placed.ids),target.uniqueIds)
    assert(board.drc===true&&board.ratlines===0&&lines.length)
    const check=verifyPlacement({...request,design:target.input.design,modules:target.input.modules},snapshot)
    assert(check.ok);assert.deepEqual(check.value,placement)
    const copper=verifyRoutes({placement,board:request.board,rules},{lines:lines.map(({id,...l})=>l),vias:vias.map(({id,type,blind,...v})=>v)})
    assert(copper.ok);assert.deepEqual(copper.value,route)
    path='pour'
    const {policy,observation,report,stitches}=board.ground
    assert(Array.isArray(stitches))
    const ground=verifyGround(board,policy,observation,stitches)
    if(!ground.ok)return ground
    assert.deepEqual(ground.value,report)
    const allVias=[...vias,...stitches]
    assert(allVias.every(v=>v.type===0&&(v.blind===null||v.blind==='')))
    const layers=snapshot.layers.copperOrder!
    const pads=parts.flatMap(p=>p.pads)
    path='gerber'
    const {evidence,titles}=measureFootprints(parts,masks)
    const {parts:measured,observation:plotted,chords}=compareGerber(readFabArchive(bytes.gerber),board,evidence)
    if(chords){
      const check=verifyGround(board,policy,plotted,stitches)
      if(!check.ok)return check
      assert(check.value.signals===report.signals&&check.value.excluded===report.excluded)
    }
    return finishFabrication(target,board,bytes,dir,masks,titles,measured,{layers,lines:lines.length,vias:allVias.length,
      stitches:stitches.length,drills:allVias.length+pads.filter(p=>p.plated).length,chords})
  }catch{return fail(path)}
}

/** Re-parse all three files and compare the original measurements. No SDK call, write or repair. */
export async function verifyFabrication(original:PcbTarget,grounded:GroundedBoard,dir:string,expected:Fabrication):Promise<Gate<Fabrication>>{
  try{
    const {target,board,saved}=structuredClone({target:original,board:grounded,saved:expected})
    return verifyBundle(dir,saved,(bytes,root,masks)=>review(target,board,bytes,root,masks))
  }catch{return fail('disk')}
}

type EvidenceName='pcb-mask-source.json'|'stack-route-reopened.json'
export function writeFabEvidence(dir:string,name:EvidenceName,data:unknown){
  const raw=JSON.stringify(data)
  assert(Buffer.byteLength(raw)<=limit*4)
  writeFileSync(join(directory(dir),name),raw,{flag:'wx',mode:0o600})
  return sha(raw)
}

export function readFabEvidence(dir:string,name:EvidenceName,digest:string):unknown{
  const path=join(directory(dir),name),s=lstatSync(path)
  assert(s.isFile()&&s.nlink===1&&s.size<=limit*4&&realpathSync(path)===path)
  const raw=readFileSync(path)
  assert(sha(raw)===digest)
  return JSON.parse(raw.toString('utf8'))
}

export async function verifyBundle<F extends Fabrication>(dir:string,saved:F,inspect:FabReview<F>):Promise<Gate<F>>{
  try{
    const root=directory(dir),bytes=readBundle(join(directory(join(root,'build')),'fab'))
    const result=inspect(bytes,root,readFabEvidence(join(root,'build'),'pcb-mask-source.json',saved.maskSha256) as MaskSource)
    if(!result.ok)return result
    assert.deepEqual(result.value,saved)
    const disk=await verifyFabFiles(root,{gate:{ok:true},files:result.value.files})
    assert(disk.ok);assert.deepEqual(disk.value,saved.files)
    return result
  }catch{return fail('disk')}
}

// Preserve the one-click fabrication objects except automatically added (unplanned) teardrops.
const api={gerber:`getGerberFile('gerber',false,'mm',undefined,undefined,undefined,
  ['Pad','Via','Track','Text','Image','Dimension','BoardOutline','BoardCutout','CopperFilled','SolidRegion','FPCStiffener','Line','PlaneZone','ComponentProperty','ComponentSilkscreen'])`,
  bom:`getBomFile('bom','xlsx')`,pickplace:`getPickAndPlaceFile('pick-and-place.csv','csv','mm')`}

/** Use a fresh external task directory and the owner's non-retrying invoke. Leave failed captures in fab-pending. */
export async function exportFabrication(original:PcbTarget,grounded:GroundedBoard,dir:string,io:FabIO<GroundedBoard>):Promise<Gate<Fabrication>>{
  try{
    const {target,board}=structuredClone({target:original,board:grounded})
    assert(target.stack===undefined&&Array.isArray(board.ground?.stitches))
    return exportBundle(target,board,dir,io,()=>readGroundedPcb(target,board,io.read),()=>
      (bytes,root,masks)=>review(target,board,bytes,root,masks))
  }catch{return fail('pour')}
}

/** Each entry supplies its own validated board, SDK readback and independent copper checks. */
export async function exportBundle<B extends Board,F extends Fabrication>(target:PcbTarget,board:B,dir:string,
  {read,record,onReopened}:FabIO<B>,recheck:()=>Promise<Gate<B>>,reviewFor:(reopened:B)=>FabReview<F>):Promise<Gate<F>>{
  let stage='design'
  try{
    const signals=checkSingleEnded(target.input.design.compiled)
    if(!signals.ok)return signals
    stage='directory'
    const root=directory(dir),build=join(root,'build')
    const pending=join(build,'fab-pending'),fab=join(build,'fab')
    if(!lstatSync(build,{throwIfNoEntry:false}))mkdirSync(build)
    directory(build);assert(!lstatSync(fab,{throwIfNoEntry:false})&&!lstatSync(pending,{throwIfNoEntry:false}))
    stage='source'
    await record('intent-pcb-fabrication',{projectId:target.binding.projectId,pcbUuid:target.pcbUuid,routeSha256:sha(JSON.stringify(board))})
    const source=await recheck()
    if(!source.ok)return source
    await onReopened?.(structuredClone(source.value))
    stage='masks'
    const masks=await readMasks(target,read)
    measureFootprints(board.placed.placement.snapshot.parts,masks)
    writeFabEvidence(build,'pcb-mask-source.json',masks)
    directory(build);mkdirSync(pending)
    const bytes={} as Bytes
    for(const kind of kinds){
      stage='export/'+kind
      const data=await readSingleEnded(read,`${pcbScope(target,target.stack?'stack':true)}
        const file=await eda.pcb_ManufactureData.${api[kind]};await check();
        if(!Number.isSafeInteger(file?.size)||file.size<=0||file.size>${limit})return null;
        const bytes=new Uint8Array(await file.arrayBuffer());await check();
        return bytes.length===file.size?Array.from(bytes):null;`)
      assert(Array.isArray(data)&&data.length&&data.length<=limit&&data.every(n=>Number.isInteger(n)&&n>=0&&n<256))
      bytes[kind]=Buffer.from(data)
      writeFileSync(join(directory(pending),names[kind]),bytes[kind],{flag:'wx'})
    }
    stage='recheck'
    assert.deepEqual(await readMasks(target,read),masks)
    const current=await recheck()
    if(!current.ok)return current
    const inspect=reviewFor(current.value),reviewed=inspect(bytes,root,masks)
    if(!reviewed.ok)return reviewed
    stage='publish'
    const written=readBundle(pending)
    assert.deepEqual(readFabEvidence(build,'pcb-mask-source.json',reviewed.value.maskSha256),masks)
    assert(kinds.every(k=>bytes[k].equals(written[k]))&&!lstatSync(fab,{throwIfNoEntry:false}))
    renameSync(pending,fab)
    const result=await verifyBundle(root,reviewed.value,inspect)
    if(result.ok)await record('pcb-fabrication',structuredClone(result.value))
    return result
  }catch(e){return pairFailure(e)??fail(stage)}
}
