import test from 'node:test'
import assert from 'node:assert/strict'
import {findSupport,type SupportSpec} from '../src/agents/research/support-library.ts'

const header={kind:'header',pitchMm:2.54,count:4} as const
const bypass={kind:'bypass',nf:100,supplyV:3.3} as const

// SDK field layout and Chinese rating strings follow the offline system-library receipts.
function fixture(spec:SupportSpec=header){
  const isHeader=spec.kind==='header',count=isHeader?spec.count:2
  const libraryUuid='system',name=isHeader?'HEADER-X':'CAP-X',supplierId='C123456'
  const footprintName=isHeader?`HDR-TH_${count}P-P${spec.pitchMm}-V-M`:'C0603'
  const description=isHeader?`插针结构:1x${count}P;间距:${spec.pitchMm}mm;安装方式:直插;排数:单排;总PIN位数:${count}P;额定电流:2.5A;`:
    '容值:0.1μF;精度:±10%;额定电压:6.3V;温度系数:X7R;'
  const symbol={uuid:'sym',libraryUuid},footprint={uuid:'fp',libraryUuid,name:footprintName}
  const association={symbol,footprint,symbolUuid:symbol.uuid,footprintUuid:footprint.uuid}
  const otherProperty:Record<string,string>={Manufacturer:'ACME','Manufacturer Part':name,Supplier:'LCSC','Supplier Part':supplierId}
  const hit={name,uuid:'dev',libraryUuid,supplierId,footprintName,description,otherProperty,...structuredClone(association)}
  const hits=[hit]
  const property={manufacturer:'ACME',manufacturerId:name,supplier:'LCSC',supplierId,otherProperty:{} as Record<string,string>}
  const device={name,uuid:'dev',libraryUuid,association,property,description}
  const pins=Array.from({length:count},(_,i)=>({pinNumber:String(i+1),pinName:String(i+1)}))
  const pads=pins.map(({pinNumber},i)=>({padNumber:pinNumber,x:0,y:i*(isHeader?100:55.12),
    width:isHeader?50:35.433,height:isHeader?50:31.496,type:'NORMAL',
    plated:isHeader,holeType:isHeader?'ROUND':undefined,layerIds:isHeader?[12]:[1]}))
  const calls:unknown[][]=[]
  const read=<T>(value:T)=>(...args:unknown[])=>{calls.push(args);return value}
  const eda={lib_LibrariesList:{getSystemLibraryUuid:read(libraryUuid)},lib_Device:{search:read(hits),get:read(device)},
    lib_Footprint:{getGeometry:read({uuid:'fp',pads})},lib_Symbol:{getGeometry:read({uuid:'sym',pins})}}
  const call=async(code:string)=>new Function('eda','return (async()=>{'+code+'})()')(eda)
  return {hit,hits,device,pads,pins,calls,call,eda}
}

test('rejects extra supplier, query and model fields or invalid specs without launching a search',async()=>{
  const f=fixture()
  for(const spec of [{...header,lcsc:'C1'},{...bypass,query:'part'},{...header,count:1},{...header,count:2.1},
    {...header,pitchMm:0},{...bypass,nf:NaN},{...bypass,supplyV:Infinity},{...bypass,nf:-1}]){
    const r=await findSupport(spec,f.call)
    assert(!r.ok&&r.issues[0].code==='INPUT_INVALID')
  }
  assert.deepEqual(f.calls,[])
})

type Mutation=(f:ReturnType<typeof fixture>)=>void
async function blocked(spec:SupportSpec,edits:Mutation[]){
  for(const change of edits){
    const f=fixture(spec);change(f)
    assert(!(await findSupport(spec,f.call)).ok,change.toString())
  }
}
test('prevents silent replacement or mixing a private library with the system library',async()=>{
  await blocked(header,[f=>f.hit.libraryUuid='user',f=>f.device.libraryUuid='project',f=>f.device.uuid='changed',
    f=>f.device.association.symbol.libraryUuid='user',f=>f.hit.symbolUuid='other',f=>f.hit.footprint.uuid='other',
    f=>f.device.property.manufacturerId='HEADER-X2',f=>f.hit.otherProperty.Manufacturer='other',
    f=>f.device.property.supplierId='C2',f=>f.device.property.supplier='other',f=>f.device.name='other',
    f=>f.hits.push({...f.hit,uuid:'other'}),f=>f.eda.lib_Footprint.getGeometry=()=>({uuid:'wrong',pads:f.pads})])
})

test('rejects incorrect gender and rating, wrong pitch, non-plated holes, missing or reordered physical pins',async()=>{
  await blocked(header,[f=>f.hit.footprintName='HDR-TH_4P-P2.54-V-F',f=>f.hit.description=f.hit.description.replace('1x4P','2x2P'),
    f=>f.hit.description=f.device.description=f.hit.description.replace('2.5A','-'),f=>f.pads[1].y=90,
    f=>f.pads[1].x=9,f=>f.pads[2].plated=false,f=>f.pads[2].holeType=undefined,f=>f.pads.pop(),
    f=>{f.pads[1].padNumber='3';f.pads[2].padNumber='2'},f=>f.pins[1].pinName='3',f=>f.pins.pop()])
})

test('does not accept missing, conflicting or insufficient MLCC ratings, polar labels or overlapping pads',async()=>{
  await blocked(bypass,[f=>f.device.description=f.hit.description.replace('μF','nF'),
    f=>f.hit.description=f.device.description=f.hit.description.replace('6.3V','2.5V'),
    f=>f.hit.description=f.device.description=f.hit.description.replace('额定电压:6.3V;',''),
    f=>f.hit.otherProperty['Voltage Rating']='10V',f=>f.device.property.otherProperty.Capacitance='10nF',
    f=>f.hit.description+='容值:1uF;',f=>f.hit.description=f.device.description=f.hit.description.replace('X7R','Y5V'),
    f=>f.pins[0].pinName='+',f=>f.pads[1].y=10,f=>f.pads[0].holeType='ROUND',f=>f.pads[1].width=0])
})

test('rejects incomplete through-hole layer coverage and conflicting dielectric aliases',async()=>{
  await blocked(header,[f=>f.pads[0].layerIds=[],f=>f.pads[1].layerIds=[1],f=>f.pads[2].type='TEST'])
  await blocked(bypass,[f=>f.hit.description+='材质(温度系数):Y5V;',f=>f.pads[0].layerIds=[2],
    f=>f.hit.description=f.device.description=f.hit.description.replace('6.3V','6.3V:2V')])
})

test('both chip terminations need contact with a distinct pad at nominal body dimensions',async()=>{
  await blocked(bypass,[f=>f.pads[1].y=110,f=>f.pads[1].x=12,f=>{f.pads[1].y=32;f.pads[0].height=12;f.pads[1].height=12}])
})

test('accepts equivalent units for verified supply ratings without trusting rounded or combined values',async()=>{
  const f=fixture(bypass)
  f.device.property.otherProperty['Voltage Rating']='6300mV'
  const r=await findSupport(bypass,f.call)
  assert(r.ok&&r.value.rating.ratedMv===6300)
  const h=fixture(header)
  h.device.property.otherProperty['Current Rating']='2500mA'
  const result=await findSupport(header,h.call)
  assert(result.ok&&result.value.rating.kind==='header'&&result.value.rating.ratedMa===2500)
})

test('checks non-default header pitch and count, distinguishes missing voltage from a verified rating',async()=>{
  const spec={...header,count:3,pitchMm:1.27}
  const f=fixture(spec)
  for(const p of f.pads){p.x=-p.y/2;p.y=0;p.width=30}
  f.pads.reverse()
  const r=await findSupport(spec,f.call)
  assert(r.ok&&r.value.rating.kind==='header')
  assert.equal(r.value.rating.ratedMa,2500)
  assert.equal(r.value.rating.ratedMv,null)
  assert.equal(r.warnings[0].code,'SOURCE_UNVERIFIED')
  assert.equal(r.value.pads,3)
  assert(f.calls.some(([q,lib])=>typeof q==='string'&&q.includes('1.27')&&lib==='system'))
  f.hit.otherProperty['Voltage Rating']='12V'
  const v=await findSupport(spec,f.call)
  assert(v.ok&&v.value.rating.ratedMv===12000&&!v.warnings.length)
})

test('verifies real capacitor units and returns identities with library evidence, independent of search order',async()=>{
  const f=fixture(bypass)
  f.hits.unshift({...f.hit,name:'BAD',uuid:'other',supplierId:'C12',description:'容值:10nF;'})
  f.device.property.otherProperty.Capacitance='100nF'
  f.hit.otherProperty['Voltage Rating']='6.3V'
  f.pins.reverse()
  const result=await findSupport(bypass,f.call)
  assert(result.ok&&result.value.rating.kind==='bypass')
  const {manufacturer,mpn,lcsc,libraryUuid,deviceUuid,symbolUuid,footprintUuid,pins,rating}=result.value
  assert.deepEqual([manufacturer,mpn,lcsc,libraryUuid,deviceUuid,symbolUuid,footprintUuid],['ACME','CAP-X','C123456','system','dev','sym','fp'])
  assert.deepEqual(pins,[{number:'1',name:'1'},{number:'2',name:'2'}])
  assert.deepEqual(rating,{kind:'bypass',nf:100,ratedMv:6300,tolerancePct:10,dielectric:'X7R',source:'library',description:f.hit.description})
})

test('does not expose SDK exceptions or treat old search-only receipts as verified',async()=>{
  for(const call of [async()=>({devices:[{name:'CAP-X'}]}),async()=>{throw Error('private detail')}]){
    const r=await findSupport(bypass,call)
    assert(!r.ok&&!JSON.stringify(r).includes('private detail'))
  }
})
