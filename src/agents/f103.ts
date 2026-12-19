import type {PinNet} from '../lceda/schematic-netlist.ts';

// ST DS5319, LQFP48 pinout and power supply scheme.
// Only for the single-rail, no backup battery, SWD development profile.
export const f103Source='https://www.st.com/resource/en/datasheet/stm32f103c8.pdf';
const required:Record<string,string>={
  1:'VBAT',7:'NRST',8:'VSSA',9:'VDDA',23:'VSS_1',24:'VDD_1',34:'PA13',
  35:'VSS_2',36:'VDD_2',37:'PA14',44:'BOOT0',47:'VSS_3',48:'VDD_3',
};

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
