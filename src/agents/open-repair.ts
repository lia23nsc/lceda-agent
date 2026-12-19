import {comparePinNets,type PinNet} from '../lceda/schematic-netlist.ts';
type Part={designator:string;componentId:string};
export function verifyParts(placed:Part[],actual:{id:string;designator:string}[]){
  const components=actual.filter(c=>c.designator);
  if(!placed.length||placed.length!==components.length||
     new Set(placed.map(p=>p.designator)).size!==placed.length||
     placed.some(p=>!p.componentId||!components.some(c=>c.id===p.componentId&&c.designator===p.designator)))
    throw Error('实际器件身份不匹配');
}

export function missingWires(expected:PinNet[],intent:PinNet[],observed:PinNet[]|null,
  placed:Part[],actual:{id:string;designator:string}[],wireCount:unknown){
  verifyParts(placed,actual);
  if(!expected.length||!intent.length||!observed||observed.length||wireCount!==0||
     comparePinNets(expected,intent).length||comparePinNets(intent,expected).length)
    throw Error('无法证明仅缺失全部导线，禁止重放');
  return {nets:expected,powerSymbols:false,documentWire:true};
}

export function verifiedBranches(expected:PinNet[],observed:PinNet[],wires:{net:string;points:{x:number;y:number}[]}[],pins:Map<string,{geom:{x:number;y:number}}>){
  const done=new Set<string>(),matched=new Set<unknown>();
  for(const net of observed)for(const pin of net.pins){
    if(done.has(pin)||!expected.some(n=>n.name===net.name&&n.pins.includes(pin)))
      throw Error('已有引脚归属不符 '+pin);
    const at=pins.get(pin)?.geom;
    const matches=wires.filter(w=>w.net===net.name&&w.points.length===2&&w.points.some(p=>p.x===at?.x&&p.y===at?.y));
    if(matches.length!==1||matched.has(matches[0]))throw Error('无法核实已有支线 '+pin);
    matched.add(matches[0]);
    done.add(pin);
  }
  if(!done.size||done.size!==wires.length)throw Error('存在未确认的线段');
  return done;
}
