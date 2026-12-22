import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {f103Knowledge} from '../src/agents/f103.ts'
import {sensor} from '../src/agents/sht40.ts'
import {sameManufacturer} from '../src/agents/research/library-match.ts'
import type {LibrarySession} from '../src/agents/research/library-session.ts'
import {findSupport} from '../src/agents/research/support-library.ts'
import {systemLibrary as query,type SystemSpec} from '../src/agents/research/system-library.ts'

const resistor={kind:'resistor',ohm:4700,tolerancePct:1,supplyV:3.4} as const
const bypass={kind:'bypass',nf:100,supplyV:3.4} as const
const libraryUuid='system'
function pad(i:number,x:number,y:number,w:number,h:number){
  const mil=(n:number)=>n/0.0254
  return {padNumber:String(i+1),x:mil(x),y:mil(y),width:mil(w),height:mil(h),type:'NORMAL',layerIds:[1],
    bbox:{minX:mil(x-w/2),minY:mil(y-h/2),maxX:mil(x+w/2),maxY:mil(y+h/2)}}
}
function part(name:string,manufacturer:string,footprintName:string,description:string,supplierId:string,
  labels=['1','2'],pads=[pad(0,-0.7,0,0.8,0.9),pad(1,0.7,0,0.8,0.9)]){
  const symbol={uuid:'sym-'+name,libraryUuid},footprint={uuid:'fp-'+name,libraryUuid,name:footprintName}
  const association={symbol,footprint,symbolUuid:symbol.uuid,footprintUuid:footprint.uuid}
  const otherProperty:Record<string,string>={Manufacturer:manufacturer,Package:footprintName,'Manufacturer Part':name}
  const device={name,uuid:'dev-'+name,libraryUuid,description,association,property:{manufacturer,manufacturerId:name,
    supplier:'LCSC',supplierId,otherProperty:{...otherProperty}}}
  const hit={name,uuid:device.uuid,libraryUuid,description,footprintName,supplierId,otherProperty,...structuredClone(association)}
  return {hit,device,pads,pins:labels.map((pinName,i)=>({pinName,pinNumber:String(i+1)}))}
}
const chip=(ohm=4700)=>part('RX-'+ohm,'ACME','R0603',`阻值:${ohm/1000}kΩ;精度:±1%;功率:1/10W;`,'C'+ohm)
const cap=(nf=100)=>part('CX-'+nf,'ACME','C0603',`容值:${nf/1000}μF;精度:±10%;额定电压:6.3V;温度系数:X7R;`,'C9'+nf)
function fixture(parts=[chip(),cap()]){
  const log:string[]=[],state={closed:true,owned:true},keys:string[]=[]
  const eda={lib_LibrariesList:{getSystemLibraryUuid:()=>libraryUuid},lib_Device:{
    search:(key:string)=>{keys.push(key);return parts.filter(p=>p.hit.name===key||
      p.hit.footprintName===(/F|X[57]R/.test(key)?'C0603':'R0603')).map(p=>p.hit)},
    get:(uuid:string)=>parts.find(p=>p.device.uuid===uuid)?.device},
    lib_Footprint:{getGeometry:(uuid:string)=>({uuid,pads:parts.find(p=>p.hit.footprintUuid===uuid)?.pads})},
    lib_Symbol:{getGeometry:(uuid:string)=>({uuid,pins:parts.find(p=>p.hit.symbolUuid===uuid)?.pins})}}
  const read=async(code:string)=>new Function('eda','return (async()=>{'+code+'})()')(eda)
  const io:LibrarySession={list:async()=>{log.push('list');return [{sessionId:'prior',status:'alive'}]},
    open:async()=>{log.push('open');return 'new'},close:async id=>{log.push('close '+id);return state.closed?{status:'closed'}:null},
    invoke:async(id,code)=>{
      assert.equal(id,'new')
      if(code.includes('getUserInfo'))return 'ready'
      if(code.includes('getCurrentProjectInfo'))return state.owned
      log.push('start');const raw=await read(code);log.push('end');return raw
    }}
  return {io,read,log,state,keys}
}

test('电阻核对搜索和详情、封装、功率及额定电压，容差计入最坏功耗',async()=>{
  for(const field of [{Resistance:'10kΩ'},{Tolerance:'±2%'},{Power:'25mW'},{'Power Rating':'10mW'},{'Voltage Rating':'3.3V'}]){
    const p=chip();Object.assign(p.device.property.otherProperty,field)
    assert(!(await findSupport(resistor,fixture([p]).read)).ok)
  }
  for(const description of ['阻值:4.7kΩ;精度:±1%;','阻值:4.7kΩ;精度:±1%;功率:2.46mW;','阻值:4.7kΩ;精度:±1%;功率:0.1W;额定功率:50mW;']){
    const p=chip();p.hit.description=p.device.description=description
    assert(!(await findSupport(resistor,fixture([p]).read)).ok)
  }
  const p=chip();Object.assign(p.device.property.otherProperty,{Resistance:'4700Ω','Power Rating':'100mW'})
  const r=await findSupport(resistor,fixture([p]).read)
  assert(r.ok&&r.value.rating.kind==='resistor'&&r.value.rating.ratedMw===100&&r.value.rating.ratedMv===null)
  assert.equal(r.warnings[0].code,'SOURCE_UNVERIFIED')
  p.pads[0].layerIds=[2]
  assert(!(await findSupport(resistor,fixture([p]).read)).ok)
})

test('跳过没有封装信息的同值候选，仍核对其余型号的详情和耐压',async()=>{
  const bad=part('RX-BAD','ACME','R0603',chip().hit.description,'C912')
  const p=chip(),{read}=fixture([bad,p])
  p.device.property.otherProperty['Voltage Rating']='50V'
  const r=await findSupport(resistor,async code=>{
    const result=await read(code)
    for(const row of result.rows??[])if(row.name==='RX-BAD')delete row.footprint
    return result
  })
  assert(r.ok&&r.value.mpn===p.hit.name&&r.value.rating.ratedMv===50000&&!r.warnings.length)
})

test('任一条输入不合法、额外料号、未审 PDF 或错误版本均不得启动空白窗口',async()=>{
  const {io,log}=fixture()
  for(const specs of [[],Array(33).fill(bypass),[resistor,null],[bypass,{...resistor,lcsc:'C1'}],
    [bypass,{...resistor,tolerancePct:100}],[{...resistor,ohm:0}],[{...resistor,supplyV:NaN}],
    [bypass,{kind:'sensor',pdf:Buffer.from('%PDF-1.7')}],[{kind:'controller',pdf:'untrusted'}]]){
    assert(!(await query(specs as SystemSpec[],io)).ok)
  }
  assert.deepEqual(log,[])
})

test('一个窗口顺序查全批，等值元件只读一次且结果互不影响',async()=>{
  const {io,log,keys}=fixture([chip(),chip(10000),cap(),cap(1000),cap(4700)])
  const r=await query([resistor,bypass,{...resistor,ohm:10000},{...bypass,nf:1000},{...bypass,nf:4700},
    {supplyV:3.4,kind:'resistor',tolerancePct:1,ohm:4700}],io)
  assert(r.ok)
  assert.deepEqual(r.value.map(m=>m.mpn),['RX-4700','CX-100','RX-10000','CX-1000','CX-4700','RX-4700'])
  assert.deepEqual(log,['list','open',...Array(10).fill(['start','end']).flat(),'close new','list'])
  assert(keys.some(k=>k.includes('4.7'))&&keys.some(k=>k.includes('10k')))
  assert.notEqual(r.value[0].pins,r.value[5].pins)
  assert.deepEqual(r.warnings.map(w=>w.path),['/library/0','/library/2','/library/5'])
})

test('辅助件只读回执丢失仅在原窗口重试一次，保留首次失败记录',async()=>{
  for(const always of [true,false]){
    const {io,log}=fixture(),invoke=io.invoke
    let calls=0
    io.invoke=async(id,code)=>{
      if(code.includes('eda.lib_Device.search')&&(++calls===1||always))throw Error('missing')
      return invoke(id,code)
    }
    const r=await query([bypass],io)
    assert.equal(calls,2);assert.equal(r.ok,!always)
    assert((r.ok?r.warnings:r.issues).some(w=>w.code==='LIBRARY_READ_RETRIED'))
    assert.deepEqual(log.filter(k=>/open|close/.test(k)),['open','close new'])
  }
})

test('启动结果未知或登录未确认，不能借辅助件重试再次打开窗口或查库',async()=>{
  for(const fault of ['open','login']){
    const {io,log}=fixture(),invoke=io.invoke
    if(fault==='open')io.open=async()=>{log.push('open');throw Error('unknown')}
    else io.invoke=async(id,code)=>code.includes('getUserInfo')?'notLoggedIn':invoke(id,code)
    assert(!(await query([bypass],io)).ok)
    assert.deepEqual(log,fault==='open'?['list','open']:['list','open','close new','list'])
  }
})

test('已取得的辅助件身份或额定值冲突不得重查后放行',async()=>{
  for(const fault of ['identity','rating','empty']){
    const {io}=fixture(),invoke=io.invoke
    let searches=0
    io.invoke=async(id,code)=>{
      const raw=await invoke(id,code) as Record<string,unknown>
      if(code.includes('eda.lib_Device.search')&&++searches===1&&fault==='empty')raw.rows=[]
      if(code.includes('eda.lib_Device.get(')&&searches===1){
        if(fault==='identity')raw.supplierId='C99999'
        if(fault==='rating')raw.description='额定电压:2V;'
      }
      return raw
    }
    const r=await query([bypass],io)
    assert(!r.ok&&searches===1,fault)
  }
})

test('身份丢失、清理失败、重复料号冲突或后续器件未命中均不交付部分结果',async()=>{
  for(const mode of ['lost','close','conflict','miss']){
    const c=cap(),p=chip()
    if(mode==='conflict')c.hit.supplierId=c.device.property.supplierId=p.hit.supplierId
    const {io,state,log}=fixture(mode==='miss'?[p]:[p,c])
    state.closed=mode!=='close';state.owned=mode!=='lost'
    const r=await query([resistor,bypass],io)
    assert(!r.ok&&!('value' in r))
    if(mode==='miss'||mode==='conflict')assert.equal(r.issues[0].path,'/library/1')
    if(mode==='close')assert.equal(r.issues[0].code,'CLEANUP_PENDING')
    assert.equal(log.includes('close new'),mode!=='lost')
  }
})

function mcu(){
  const port=(name:string,start:number,count:number)=>Array.from({length:count},(_,i)=>name+(i+start))
  const labels=['VBAT','PC13-TAMPER-RTC','PC14-OSC32_IN','PC15-OSC32_OUT','PD0-OSC_IN','PD1-OSC_OUT',
    'NRST','VSSA','VDDA','PA0-WKUP',...port('PA',1,7),...port('PB',0,3),'PB10','PB11','VSS_1','VDD_1',
    ...port('PB',12,4),...port('PA',8,6),'VSS_2','VDD_2','PA14','PA15',...port('PB',3,5),'BOOT0','PB8','PB9','VSS_3','VDD_3']
  const pads=labels.map((_,i)=>{
    const along=(i%12-5.5)*0.5,side=Math.floor(i/12)
    const [x,y]=[[-4,-along],[along,-4],[4,along],[-along,4]][side]
    const p=pad(i,x,y,side%2?0.3:1.2,side%2?1.2:0.3)
    if(side%2)[p.width,p.height]=[p.height,p.width]
    return p
  })
  return part(f103Knowledge.model,'ST(意法半导体)','LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL','','C101',labels,pads)
}
function sht(){
  const pads=[[-0.45,0.4],[-0.45,-0.4],[0.45,-0.4],[0.45,0.4]].map(([x,y],i)=>pad(i,x,y,0.5,0.3))
  return part(sensor.model,'Sensirion(盛思锐)','DFN-4_L1.5-W1.5-P0.80-BL-EP','','C102',
    [...Object.values(sensor.labels),'EP'],[...pads,pad(4,0,0,0.28,0.65)])
}

function fourPads(rotate=false){
  const mpn='SHT41-AD1B-R2'
  const pads=[[-27.56,15.75],[-27.56,-15.75],[27.56,-15.75],[27.56,15.75]].map(([x,y],i)=>
    rotate?pad(i,-y*0.0254,x*0.0254,0.3,0.5):pad(i,x*0.0254,y*0.0254,0.5,0.3))
  return part(mpn,'Sensirion(盛思锐)','DFN-4_L1.5-W1.5-'+mpn,'','C103',Object.values(sensor.labels),pads.reverse())
}

test('厂商仅允许核准的完整别名，拒绝混用地域或别家名称',()=>{
  assert(sameManufacturer('STMicroelectronics','ST(意法半导体)'))
  for(const name of ['Sensirion','Sensirion(盛思锐)','Sensirion(瑞士盛思锐)'])assert(sameManufacturer('Sensirion',name))
  for(const name of ['瑞士盛思锐','Sensirion(瑞士)','Sensirion(其他盛思锐)','Sensirion(瑞士盛思锐)代理','Sensirion(意法半导体)'])
    assert(!sameManufacturer('Sensirion',name))
})

// Local documents, never downloaded by this suite or copied into the repository.
if(process.env.LCEDA_ST_REVIEWED_PDF&&process.env.LCEDA_SHT_REVIEWED_PDF){
  const controller={kind:'controller',pdf:readFileSync(process.env.LCEDA_ST_REVIEWED_PDF)} as const
  const sensorDoc={kind:'sensor',pdf:readFileSync(process.env.LCEDA_SHT_REVIEWED_PDF)} as const
  test('制造约束使用同版手册核准四盘候选，按编号和旋转复核图 17、18',async()=>{
    const spec={...sensorDoc,requirePcb:true} as const
    for(const rotate of [false,true]){
      const p=fourPads(rotate),{io,keys}=fixture([sht(),p])
      const r=await query([sensorDoc,spec,spec],io)
      assert(r.ok,JSON.stringify(r.ok?null:r.issues))
      assert.deepEqual(keys,[sensor.model,p.hit.name])
      const d=r.value[1]
      assert('kind' in d&&d.kind==='sensor'&&d.land?.pads.length===4)
      assert.equal(d.land.footprintUuid,p.hit.footprintUuid)
      assert.equal(d.mpn,p.hit.name);assert.equal(d.pads,4)
      assert.deepEqual(r.warnings.map(w=>w.path),['/library/0'])
    }
    const edits:((p:ReturnType<typeof fourPads>)=>unknown)[]=[
      p=>{p.pins.push({pinName:'EP',pinNumber:'5'});p.pads.push(pad(4,0,0,0.4,1.1))},
      p=>p.pads[0]=pad(3,0.7,0.4,0.52,0.3),p=>p.pads[1]=pad(2,0.7,-0.4,0.5,0.32),
      p=>p.pads[0]=pad(3,0.72,0.4,0.5,0.3),p=>p.pads[0]=pad(3,0.7,0.42,0.5,0.3),
      p=>p.pads.forEach(x=>x.padNumber=String(5-Number(x.padNumber))),p=>p.pads[2].layerIds=[2],
      p=>{p.device.association.footprint.name=p.hit.footprintName=p.hit.footprint.name=
        p.hit.otherProperty.Package=p.device.property.otherProperty.Package='DFN-4_L1.5-W1.5-P0.80-BL-ep'},
      p=>p.pins[0].pinName='SCL',p=>p.hit.otherProperty.Manufacturer='Other',
      p=>p.device.property.manufacturerId=sensor.model,p=>p.hit.footprintName='DFN-4_L1.5-W1.5-'+sensor.model]
    for(const edit of edits){
      const p=fourPads();edit(p)
      const {io,keys}=fixture([sht(),p])
      assert(!(await query([spec],io)).ok,String(edit))
      assert.deepEqual(keys,[p.hit.name])
    }
  })
  test('只读查库回执缺失仅重试一次，身份冲突和窗口切换均不得继续',async()=>{
    for(const fault of ['first','always','changed','wrong']){
      const {io,state,log}=fixture([mcu()]),invoke=io.invoke
      let calls=0
      io.invoke=async(id,code)=>{
        if(!code.includes('eda.lib_Device.'))return invoke(id,code)
        calls++
        if(fault==='wrong')return {error:'unique'}
        if(fault==='changed')state.owned=false
        if(fault==='always'||calls===1)throw Error('missing')
        return invoke(id,code)
      }
      const r=await query([controller],io)
      assert.equal(calls,['changed','wrong'].includes(fault)?1:2,fault)
      assert.equal(log.filter(s=>s==='open').length,1)
      assert.equal(log.includes('close new'),fault!=='changed')
      assert.equal(r.ok,fault==='first')
      if(r.ok)assert(r.warnings.some(w=>w.code==='LIBRARY_READ_RETRIED'))
    }
  })
  test('两份原厂摘要逐脚核库，旋转包围盒与 EP 警告保留，PDF 不随输出流出',async()=>{
    const {io,keys}=fixture([mcu(),sht()])
    const r=await query([controller,sensorDoc,controller],io)
    assert(r.ok)
    assert.deepEqual(keys,[f103Knowledge.model,sensor.model])
    assert.deepEqual(r.value.map(d=>[d.manufacturer,d.package,d.pads]),[['STMicroelectronics','LQFP48',48],['Sensirion','DFN',5],['STMicroelectronics','LQFP48',48]])
    assert('sha256' in r.value[0]&&r.value[0].sha256===f103Knowledge.sha256)
    assert(!JSON.stringify(r).includes('Buffer')&&r.warnings.some(w=>w.path==='/library/1'&&w.message.includes('EP')))
  })
  test('拒绝厂商、订货号、符号、焊盘脚序、脚距、封装和附加中心焊盘冲突',async()=>{
    type Change=(c:ReturnType<typeof mcu>,s:ReturnType<typeof sht>)=>void
    const changes:Change[]=[c=>c.hit.otherProperty.Manufacturer='Other',c=>c.device.property.manufacturerId+='TR',
      c=>c.pins[45].pinName='PB8',c=>c.pads[1].x+=3,c=>c.pads[0].layerIds=[2],
      c=>c.hit.footprintName='LQFP-48_L8.0-W8.0-P0.50-LS9.0-BL',c=>c.hit.footprintName='QFN-48',
      c=>{c.pads[0].padNumber='2';c.pads[1].padNumber='1'},(_,s)=>s.pins[0].pinName='SCL',
      (_,s)=>s.pins[4].pinName='GND',(_,s)=>s.pads[4].y+=1,(_,s)=>s.pads.pop(),
      (_,s)=>s.pads[1].y-=2,(_,s)=>s.pads[2].bbox.minX-=100,(_,s)=>s.hit.footprintName='DFN-8']
    for(const change of changes){
      const a=mcu(),b=sht();change(a,b)
      assert(!(await query([controller,sensorDoc],fixture([a,b]).io)).ok,String(change))
    }
  })
}
