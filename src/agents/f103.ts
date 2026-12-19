import type {PinNet} from '../lceda/schematic-netlist.ts';

// ST DS5319, LQFP48 pinout and power supply scheme.
// Only for the single-rail, no backup battery, SWD development profile.
export const f103Source='https://www.st.com/resource/en/datasheet/stm32f103c8.pdf';
const required:Record<string,string>={
  1:'VBAT',7:'NRST',8:'VSSA',9:'VDDA',23:'VSS_1',24:'VDD_1',34:'PA13',
  35:'VSS_2',36:'VDD_2',37:'PA14',44:'BOOT0',47:'VSS_3',48:'VDD_3',
};

export const f103Goal='设计 STM32F103C8T6 最小系统，外部稳定 3.3V 单电源，内部 HSI，从用户 Flash 启动，使用 10k 下拉和 100nF 复位电容。供电双针按正负顺序，复位双针按信号、地顺序，四针 SWD 顺序为目标电压参考、地、数据、时钟。保留必要的数字和模拟去耦，其他 GPIO 不引出，不增加其他模块。';

export type HardwareKnowledge={
  model:string;pinCount:number;labels:Record<number,string>;notes:string;
  connections:Record<number,string>;roles:Record<string,number>;
  source:string;revision:string;sha256:string;
};

// Board constraints below apply to this single-supply profile, not all F103 designs.
export const f103Knowledge:HardwareKnowledge={
  model:'STM32F103C8T6',pinCount:48,labels:required,source:f103Source,
  revision:'DS5319 Rev 20',sha256:'1e54ce18e6c34c5b4a78986f26e245e143748c721009fc9af5953795c30686bc',
  notes:'LQFP48，PA13 为 SWDIO，PA14 为 SWCLK。数字电源各 100nF，VDD3 另配 4.7uF，VDDA 旁路 1uF 和 10nF。无独立 VBAT 电池。',
  connections:{1:'VCC',7:'NRST',8:'GND',9:'VCC',23:'GND',24:'VCC',34:'SWDIO',
    35:'GND',36:'VCC',37:'SWCLK',44:'BOOT0',47:'GND',48:'VCC'},
  roles:{STM32F103C8T6:1,'HDR2:VCC,GND':1,'HDR2:NRST,GND':1,'HDR4:VCC,GND,SWDIO,SWCLK':1,
    '10k:BOOT0,GND':1,'100nF:GND,NRST':1,'100nF:GND,VCC':3,'4.7uF:GND,VCC':1,
    '1uF:GND,VCC':1,'10nF:GND,VCC':1},
};

export function reviewedKnowledge(facts:Record<string,unknown>):HardwareKnowledge{
  const k=f103Knowledge;
  const pages={1:28,7:28,8:28,9:28,23:30,24:30,34:31,35:31,36:31,37:32,44:32,47:33,48:33};
  if(facts.source!==k.source||facts.sha256!==k.sha256||facts.revision!==k.revision||
     JSON.stringify(facts.pages)!==JSON.stringify(pages)||
     facts.figurePage!==36||facts.bulkPin!=='VDD3'||facts.bulk!=='4.7uF'||
     JSON.stringify(facts.values)!==JSON.stringify(['1uF','10nF','100nF','4.7uF'])||
     JSON.stringify(facts.labels)!==JSON.stringify(required))throw Error('资料或引脚不匹配，禁止自动采用');
  return {...k,labels:facts.labels as Record<number,string>};
}

export function checkF103Pins(pins:{number:string;name:string}[]){
  const numbers=new Set(pins.map(p=>p.number));
  if(pins.length!==48||!Array.from({length:48},(_,i)=>String(i+1)).every(n=>numbers.has(n)))
    throw Error('STM32F103C8T6 应为 LQFP48，需核对引脚编号');
  for(const {number,name} of pins){
    if(required[number]&&name.toUpperCase().split('/')[0]!==required[number])
      throw Error('ST DS5319 表 5 引脚 '+number+' 应为 '+required[number]);
  }
}

export function checkF103(ref:string,pins:{number:string;name:string}[],nets:PinNet[]){
  checkF103Pins(pins);
  const groups=[[1,9,24,36,48],[8,23,35,47],[34],[37],[44],[7]];
  const owners=new Set<string>();
  for(const group of groups){
    const matches=group.map(n=>nets.find(net=>net.pins.includes(ref+'.'+n))?.name);
    const first=matches[0];
    if(!first||matches.some(n=>n!==first)||owners.has(first))
      throw Error('请复核 STM32 单电源 SWD 方案引脚 '+group.join(','));
    owners.add(first);
  }
}
