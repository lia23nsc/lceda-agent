import assert from 'node:assert/strict'
import test from 'node:test'
import {routeBoard} from './research-pcb-route-fixture.ts'
import {pourFixture} from './research-pcb-pour-fixture.ts'
import {routePcb} from '../src/agents/research/pcb-route-run.ts'
import {requiresPairRouting,checkSingleEnded} from '../src/agents/research/pcb-differential.ts'
import * as differential from '../src/agents/research/pcb-differential.ts'

const pair={name:'USB',positiveNet:'DATA_P',negativeNet:'DATA_N'}
test('独立差分试片须有唯一同名、同极性的 SDK 声明，兼容数组与键值表',()=>{
  for(const raw of [[pair],{USB:pair}])assert(differential.checkPairDeclaration(raw,pair).ok)
  for(const raw of [[],null,{},[pair,pair],{a:pair,b:pair},[{...pair,name:'ALT'}],[{...pair,extra:0}],
    [{...pair,positiveNet:pair.negativeNet,negativeNet:pair.positiveNet}],[{...pair,positiveNet:'other'}]])
    assert(!differential.checkPairDeclaration(raw,pair).ok)
  for(const invalid of [{...pair,name:' '},{...pair,positiveNet:pair.negativeNet}])
    assert(!differential.checkPairDeclaration([invalid],invalid).ok)
})

test('明确接口变体、差分角色与收发器总线脚，避免把普通 GPIO 当成总线',async()=>{
  for(const label of ['USB_OTG_FS_DM','USB_FS_DPLUS','USB2_DMINUS','USBDP1','CAN_HIGH','CAN2_LOW','CANFD_H',
    'RS_422_RX+','ETH_MDI0_P','MDI1_N','RXP1','DP_AUX-','SSTXP1','USB_D＋','差分正','differential-negative','diff_p'])
    assert(requiresPairRouting([label]),label)
  const {target:{input:{design:{compiled}}}}=await routeBoard(),c=compiled.mapping.get('U1')!
  c.pins[0].label='A';c.pins[1].label='B';c.purpose='2 pin header';assert(checkSingleEnded(compiled).ok)
  c.purpose='RS-485 transceiver';assert(!checkSingleEnded(compiled).ok)
  c.pins[0].label='DI';c.pins[1].label='RO';assert(checkSingleEnded(compiled).ok)
})

test('实际启用的差分脚即使改网名或只接一端也不能走普通寻路器',async()=>{
  const {target:{input:{design:{compiled}}}}=await routeBoard()
  assert(checkSingleEnded(compiled).ok)
  const pin=compiled.mapping.get('U1')!.pins[0]
  pin.label='CANH'
  const stopped=checkSingleEnded(compiled)
  assert(!stopped.ok&&stopped.issues[0].code==='DIFFERENTIAL_REQUIRED')
  compiled.wiring.nets=compiled.wiring.nets.filter(n=>!n.pins.includes('U1.'+pin.number))
  assert(checkSingleEnded(compiled).ok)
})

test('CAN 编译器的 H/L 角色跟随同器件完整脚表，改网名或仅接一端仍需复核',async()=>{
  const {target:{input:{design:{compiled}}}}=await routeBoard(),c=compiled.mapping.get('U1')!
  c.purpose='interface'
  c.pins=['TX','RX','H','L','VCC','GND'].map((role,i)=>({...c.pins[0],number:String(i+1),label:String(i+1),role}))
  const net=compiled.wiring.nets[0]
  net.name='LINE_1'
  assert(checkSingleEnded(compiled).ok,'仅启用逻辑侧 TX/RX')
  for(const pin of ['3','4']){
    net.pins=net.pins.filter(s=>!s.startsWith('U1.')).concat('U1.'+pin)
    assert(!checkSingleEnded(compiled).ok,pin)
  }
  c.pins=c.pins.slice(2,4)
  assert(checkSingleEnded(compiled).ok,'仅凭 H/L 不能认定 CAN')
  c.purpose='CAN FD 收发器'
  assert(!checkSingleEnded(compiled).ok)
})

test('只启用成对管脚之一或复用别名时由实际脚表拦截，未连接的 USB-C 数据脚不影响取电',async()=>{
  const {target:{input:{design:{compiled}}}}=await routeBoard(),c=compiled.mapping.get('J1')!
  c.purpose='USB-C 取电'
  const [p,n]=c.pins
  p.label='VBUS';n.label='GND'
  c.pins.push({...p,label:'DP1',number:'A6'},{...p,label:'DM1',number:'A7'})
  assert(checkSingleEnded(compiled).ok)
  const net=compiled.wiring.nets[0];net.name='RENAMED';net.pins.push('J1.A7')
  assert(!checkSingleEnded(compiled).ok)
  c.purpose='connector'
  for(const [a,b] of [['AUX_P','AUX_N'],['CHANNEL-','CHANNEL+'],['PA12 (USB_DP)','GPIO'],['GPIO','PB3|USB_DM']]){
    c.pins[2].label=a;c.pins[3].label=b
    const active=a.startsWith('PA')?'A6':'A7'
    net.pins[net.pins.length-1]='J1.'+active
    assert(!checkSingleEnded(compiled).ok,a+'/'+b)
  }
  c.pins[3].label='IO_3';c.pins[3].role='differential'
  assert(!checkSingleEnded(compiled).ok)
})

test('正负电源与单端接口不误报，高速数据、参考时钟和通道别名仍检查单端缺失',()=>{
  for(const rail of ['','V','VIN','VBAT','VOUT','BAT','VCC','VDD','5V','3V3'])
    assert(!requiresPairRouting([rail+'+',rail+'−',rail+'_P',rail+'_N']),rail)
  for(const pin of ['CAN1_TX','CAN1_RX','I2C_SCL','I2C_SDA','UART_TX','UART_RX','RS485_nRE','PCIE_WAKE_N','ETH_INT_N','USB_ID','USB_EN_N'])
    assert(!requiresPairRouting([pin]),pin)
  for(const pin of ['MIPI_CSI2_D0_N','DSI_CLK_P','PCIe_PERn0','PETp0','TMDS_TX2+','HDMI_TXC-','DDR_DQS1_N','USB_OTG_HS_DP'])
    assert(requiresPairRouting([pin]),pin)
  for(const pin of ['USB_D−2','D-1','TX-0','SSRX-2','PCIE_RX-1','RS-422_TX-3'])assert(requiresPairRouting([pin]),pin)
})

test('仅给出已核准的 RS-485 管脚功能时，低有效使能和 UART 侧无须按差分走线',async()=>{
  const {target:{input:{design:{compiled}}}}=await routeBoard(),c=compiled.mapping.get('U1')!
  c.pins=['RO','DI','DE','RE_N','B','A'].map((label,i)=>({...c.pins[0],number:String(i+1),label}))
  const net=compiled.wiring.nets[0]
  for(const pin of c.pins){
    net.pins=net.pins.filter(s=>!s.startsWith('U1.')).concat('U1.'+pin.number)
    assert.equal(checkSingleEnded(compiled).ok,!['A','B'].includes(pin.label),pin.label)
  }
})

test('识别差分网络命名和缺失搭档，保留单端 MCU 接口、低有效信号和 USB-C 供电',()=>{
  for(const nets of [['USB_DP'],['USB_D-'],['D+','D-'],['DP','DM'],['USB1_D_P','USB1_D_N'],['CAN1_H','CAN1_L'],
    ['CANH'],['CAN_L'],['RS485_A','RS485_B'],['TX0_P','TX0_N'],['LVDS_IN_P'],['MIPI_CLK_N'],['CUSTOM+','CUSTOM-']])
    assert(requiresPairRouting(nets),nets.join(','))
  assert(!requiresPairRouting(['VCC','GND','SDA','SCL','SWDIO','SWCLK','CAN_TX','CAN_RX','UART_TX','UART_RX','NRST','RESET_N','INT_N','CC1','CC2','VBUS','VIN+','V-','A','B']))
})

test('接口前缀不能把普通控制脚当差分，复用引脚、差分时钟和带通道号的正负脚不能漏掉',()=>{
  for(const pin of ['USB_EN','USB_OVP','USB_DET_N','ETH_INT_N','ETH_MDIO','ETH_RESET_N','USB_CONN','MIPI_RST_N','CAN_STB','PCIE_PERST_N'])
    assert(!requiresPairRouting([pin]),pin)
  for(const pin of ['USB_DM','USB_DN','USB2.0_D+','PA11/USB_DM','CAN_H','RS-485B','USB_SS_TX1-','TXD0+','ETH_RXN','PCIE_TXP0','HDMI_D0_N','MIPI_D0P','LVDS_A1N','REFCLK-','SATA_RX_N','DQS0_P','USB D−'])
    assert(requiresPairRouting([pin]),pin)
  assert(requiresPairRouting(['TXP','TXN']))
  assert(requiresPairRouting(['RX_N2','RX_P2']))
})

test('EDA 已声明差分对、返回状态不明或写前增加差分对都阻止单端写铜',async()=>{
  for(const fault of ['registered','unknown','changed']){
    const f=await routeBoard(),placed=await f.run();assert(placed.ok)
    let changed=false
    Object.assign(f.eda,{pcb_Drc:{getAllDifferentialPairs:()=>fault==='unknown'?null:fault==='changed'&&!changed?[]:[{positive:'a',negative:'b'}]}})
    const out=await routePcb(f.target,placed.value,f.rules,{read:f.read,record:name=>{if(name==='intent-pcb-route')changed=true}})
    assert(!out.ok);assert.equal(out.issues[0].code,fault==='unknown'?'DIFFERENTIAL_UNVERIFIED':'DIFFERENTIAL_REQUIRED')
    assert.equal(f.traces.length,0);assert.equal(f.vias.length,0)
  }
})

test('单端布线中途被注册差分，停止下一次写入，不保存',async()=>{
  const f=await routeBoard(),placed=await f.run();assert(placed.ok)
  f.events.length=0
  Object.assign(Reflect.get(f.eda,'pcb_Drc'),{getAllDifferentialPairs:()=>f.traces.length+f.vias.length?{USB:pair}:[]})
  const out=await routePcb(f.target,placed.value,f.rules,{read:f.read,record:f.record})
  assert(!out.ok&&out.issues[0].code==='DIFFERENTIAL_REQUIRED')
  assert.equal(f.traces.length+f.vias.length,1);assert(!f.events.includes('save'))
})

test('独立重开铺铜板按连接脚与实时差分登记双重核对',async()=>{
  const f=await pourFixture(),out=await f.runPour();assert(out.ok)
  const pin=f.target.input.design.compiled.mapping.get('U1')!.pins[0],before=pin.label
  pin.label='CANH';const changed=await f.reopen(out.value)
  assert(!changed.ok&&changed.issues[0].code==='DIFFERENTIAL_REQUIRED')
  pin.label=before
  Object.assign(Reflect.get(f.eda,'pcb_Drc'),{getAllDifferentialPairs:()=>[pair]})
  const registered=await f.reopen(out.value);assert(!registered.ok&&registered.issues[0].code==='DIFFERENTIAL_REQUIRED')
})
