import type {BusLimits,DeviceFacts} from './bus.ts';
import type {PinMap} from './open-design.ts';

// Sensirion SHT4x v7.3 pp.16–17: the die pad has no electrical connection.
export function sensorUnused({ref,pins}:PinMap){
  const ep=pins.some(p=>p.number==='5'&&p.name==='EP');
  if(pins.length!==Object.keys(sensor.labels).length+Number(ep)||Object.entries(sensor.labels).some(([num,label])=>
    !pins.some(pin=>pin.number===num&&pin.name.toUpperCase()===label)))
    throw Error(ref+' 实际引脚与原厂资料不一致');
  return ep?[ref+'.5']:[];
}

export const sensorSource='https://sensirion.com/media/documents/33FD6951/6A7C10A0/HT_DS_Datasheet_SHT4x_V7.3.pdf';
export const sensor:DeviceFacts={model:'SHT40-AD1B-R3',minV:1.08,maxV:3.6,bypassNF:100,
  labels:{1:'SDA',2:'SCL',3:'VDD',4:'VSS'}};
// System assumptions for the test fixture, not measured bus characteristics.
export const limits:BusLimits={volts:3.3,capPf:100,riseNs:1000,sinkMa:3,lowV:0.4};
export const goal='设计 SHT40-AD1B-R3 温湿度采集小板，3.3 V 单电源，标准模式 100 kHz，主机无上拉，接线端为一排四针，顺序为供电、地、时钟、数据。不需要其他功能。';
