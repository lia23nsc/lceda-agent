import test from 'node:test'
import assert from 'node:assert/strict'
import {matchLibrary} from '../src/agents/research/library-match.ts'
import type {OfficialSource} from '../src/agents/research/sources.ts'

const mpn='X123DBVR',libraryUuid='system',lcsc='C123456'
const source:OfficialSource={identity:{manufacturer:'TI',mpn,package:'SOT-23-5'},family:'X123',
  order:{productPage:'https://www.ti.com/product/X123/part-details/'+mpn,locator:'meta '+mpn,pkg:'SOT-23 (DBV)',code:'DBV',count:5,sha256:'a'.repeat(64)},
  sourceUrl:'https://www.ti.com/lit/gpn/X123',finalUrl:'https://www.ti.com/lit/gpn/X123',pdf:Buffer.from('fixture'),
  sha256:'b'.repeat(64),fetchedAt:'2026-01-01T00:00:00.000Z',cached:false}

function fixture(){
  const symbol={uuid:'sym',libraryUuid},footprint={uuid:'fp',libraryUuid}
  const association={symbol,footprint,symbolUuid:symbol.uuid,footprintUuid:footprint.uuid}
  const device={name:mpn,uuid:'dev',libraryUuid,association,property:{manufacturer:'TI(德州仪器)',manufacturerId:mpn,
    supplier:'LCSC',supplierId:lcsc,otherProperty:{Package:'SOT-23-5'}}}
  const hit={...structuredClone(association),name:mpn,uuid:'dev',libraryUuid,supplierId:lcsc,
    footprintName:'SOT-23-5',otherProperty:{Manufacturer:'Texas Instruments','Manufacturer Part':mpn}}
  const hits=[{...hit,name:mpn+'-EV'},hit]
  const pins=['A','B','GND','Y','VCC'].map((pinName,i)=>({pinNumber:String(i+1),pinName}))
  const pads=pins.map(({pinNumber},i)=>({padNumber:pinNumber,x:2*i,y:0,width:1,height:1}))
  const calls:unknown[]=[]
  const read=<T>(value:T)=>(...args:unknown[])=>{calls.push(args);return value}
  const eda={lib_LibrariesList:{getSystemLibraryUuid:read(libraryUuid)},lib_Device:{search:read(hits),get:read(device)},
    lib_Footprint:{getGeometry:read({uuid:'fp',pads})},lib_Symbol:{getGeometry:read({uuid:'sym',pins})}}
  const call=async(code:string)=>new Function('eda','return (async()=>{'+code+'})()')(eda)
  return {hit,hits,device,pads,pins,calls,call,eda}
}

test('blocks C codes, extra model fields and absent official pin count before any library call',async()=>{
  const {calls,call}=fixture()
  for(const s of [{...source,identity:{...source.identity,mpn:lcsc},family:'C123'},
    {...source,identity:{...source.identity,lcsc}},{...source,lcsc},{...source,order:{...source.order,count:null}}]){
    const r=await matchLibrary(s,call)
    assert(!r.ok)
  }
  assert.deepEqual(calls,[])
})

test('rejects near names, duplicate orders and missing or conflicting official library identities',async()=>{
  const cases:((f:ReturnType<typeof fixture>)=>void)[]=[
    f=>f.hit.name=mpn+'_C123456', f=>f.hits.push({...f.hit,uuid:'second'}),f=>f.hit.libraryUuid='project',
    f=>f.device.uuid='other',f=>f.device.libraryUuid='local',f=>f.device.association.footprint!.libraryUuid='user',
    f=>f.device.association.symbol.libraryUuid='local',f=>f.hit.footprintUuid='other',f=>f.hit.symbol.uuid='other',
    f=>f.device.property.manufacturerId=mpn+'G4',f=>f.hit.otherProperty['Manufacturer Part']='another',
    f=>f.device.property.manufacturer='NotTI',f=>f.hit.otherProperty.Manufacturer='Unrelated',
    f=>f.device.property.supplier='Other',f=>f.hit.supplierId='C000001',
    f=>f.device.property.otherProperty.Package='SC-70-5',f=>f.hit.footprintName='SOT-23 (DCK)',
    f=>{f.device.property.manufacturer='';f.hit.otherProperty.Manufacturer=''},
    f=>{f.device.property.otherProperty.Package='';f.hit.footprintName=''}]
  for(const change of cases){
    const f=fixture();change(f)
    assert(!(await matchLibrary(source,f.call)).ok,change.toString())
  }
})

test('checks actual symbol pins and footprint geometry, including duplicated numbers, overlap and incomplete pads',async()=>{
  const cases:((f:ReturnType<typeof fixture>)=>void)[]=[f=>f.pads.pop(),f=>f.pads[0].padNumber='2',
    f=>f.pads[0].width=0,f=>f.pads[0].x=2,f=>f.pins[0].pinNumber='6',f=>f.pins.pop(),
    f=>f.eda.lib_Footprint.getGeometry=()=>({uuid:'foreign',pads:f.pads})]
  for(const change of cases){
    const f=fixture();change(f)
    assert(!(await matchLibrary(source,f.call)).ok,change.toString())
  }
})

test('old search receipts and failed SDK calls never produce a match or expose exceptions',async()=>{
  for(const call of [async()=>({devices:[{name:mpn,lcsc,libraryUuid}]}),async()=>{throw Error('private detail')}]){
    const result=await matchLibrary(source,call)
    assert(!result.ok&&!JSON.stringify(result).includes('private detail'))
  }
})

test('accepts only a complete dimensional suffix with matching two-row pad pitch, keeping TSOT distinct',async()=>{
  const name='SOT-23-5_L3.0-W1.7-P0.95-LS2.8-BR'
  async function run(footprint:string,offset=0,rotated=false){
    const {hit,device,pads,call}=fixture()
    hit.footprintName=footprint
    device.property.otherProperty.Package=''
    const points=[[0,0],[0,37.4],[0,74.8+offset],[100,74.8],[100,0]]
    points.forEach(([x,y],i)=>Object.assign(pads[i],rotated?{x:y,y:x}:{x,y}))
    return matchLibrary(source,call)
  }
  for(const result of [await run('T'+name),await run(name+'_ALIAS'),await run(name.replace('1.7','0.0')),
    await run(name.replace('0.95','0.65')),await run(name,3),await run(name.replace('BR','UNKNOWN'))]){
    assert(!result.ok&&result.issues[0].code==='PART_MISMATCH')
  }
  for(const rotated of [false,true]){
    const result=await run(name,0,rotated)
    assert(result.ok&&result.value.package==='SOT-23-5')
  }
})

test('reads one exact system entry by full order and preserves numbered pins for electrical review',async()=>{
  const f=fixture()
  const result=await matchLibrary(source,f.call)
  assert(result.ok,JSON.stringify(result))
  assert.deepEqual(result.value,{manufacturer:'TI',mpn,lcsc,package:'SOT-23-5',libraryUuid,deviceUuid:'dev',
    footprintUuid:'fp',symbolUuid:'sym',pads:5,pins:f.pins.map(p=>({number:p.pinNumber,name:p.pinName}))})
  assert.deepEqual(f.calls,[[],[mpn,libraryUuid,undefined,undefined,24,1],['dev',libraryUuid],['fp',libraryUuid],['sym',libraryUuid]])
})
