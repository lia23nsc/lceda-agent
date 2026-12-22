import {isDeepStrictEqual} from 'node:util';
import {comparePinNets,type PinNet} from '../lceda/schematic-netlist.ts';
import {outward,STUB_LENGTH} from '../lceda/schematic-layout.ts';
import {branchLengths,powerDirection} from '../lceda/schematic-plan.ts';
import {sheetArea,type SheetIntent} from '../lceda/schematic-sheet.ts';
import type {PinGeometry} from '../lceda/workflow.ts';
type Part={designator:string;componentId:string};
export function verifyParts(placed:Part[],actual:{id:string;designator:string}[]){
  const components=actual.filter(c=>c.designator);
  if(!placed.length||placed.length!==components.length||
     new Set(placed.map(p=>p.designator)).size!==placed.length||
     placed.some(p=>!p.componentId||!components.some(c=>c.id===p.componentId&&c.designator===p.designator)))
    throw Error('实际器件身份不匹配');
}

type SavedPin={number:string;name:string;side:string;at:number[]};
export function verifiedPlacedPins(saved:SavedPin[],live:Pick<PinGeometry,'pinNumber'|'pinName'|'side'|'x'|'y'>[]){
  if(!Array.isArray(saved)||!saved.length||saved.length!==live.length)throw Error('器件引脚数量不符');
  const byNumber=new Map(saved.map(p=>[p.number,p]));
  return live.map(({pinNumber:number,pinName:name,side,x,y})=>{
    const pin=byNumber.get(number);
    if(!number||!pin||pin.name!==name||!side||pin.side!==side||!Number.isFinite(x)||!Number.isFinite(y)||
       !Array.isArray(pin.at)||pin.at.length!==2||pin.at[0]!==x||pin.at[1]!==y)
      throw Error('器件引脚身份或几何不符 '+number);
    byNumber.delete(number);
    return {number,name,side,at:[x,y]};
  });
}

export function missingWires(expected:PinNet[],intent:PinNet[],observed:PinNet[]|null,
  placed:Part[],actual:{id:string;designator:string}[],wireCount:unknown){
  verifyParts(placed,actual);
  if(!expected.length||!intent.length||!observed||observed.length||wireCount!==0||
     comparePinNets(expected,intent).length||comparePinNets(intent,expected).length)
    throw Error('无法证明仅缺失全部导线，禁止重放');
  return {nets:expected,powerSymbols:false,documentWire:true};
}

type SheetReceipt={
  input?:{sheet?:unknown};r?:{ok:boolean;data?:{frame?:unknown;snapshot?:{frame:unknown}}};
  plan?:Pick<SheetIntent,'area'>;snapshot?:{frame:unknown};
};
export function verifyRecoverySheet(frame:unknown,plan:Pick<SheetIntent,'area'>|undefined,receipts:SheetReceipt[]){
  const area=sheetArea(frame);
  const check=(saved:unknown)=>{
    if(!isDeepStrictEqual(area,saved))throw Error('恢复前图框已变化，请重新排版');
  };
  if(plan!==undefined)check(plan?.area);
  for(const {input,r,plan,snapshot} of receipts){
    if(plan!==undefined)check(plan?.area);
    if(snapshot)check(sheetArea(snapshot.frame));
    if(r?.data?.snapshot)check(sheetArea(r.data.snapshot.frame));
    if(input?.sheet===true){
      if(r?.ok!==false)check(sheetArea(r?.data?.frame));
    }else if(input?.sheet!==undefined)check(input.sheet);
  }
}

type Call=(stage:string,tool:string,input:Record<string,unknown>)=>Promise<Record<string,any>>;
export async function repairWiring(call:Call,input:ReturnType<typeof missingWires>,partial:boolean){
  const sheet=sheetArea((await call('SHEET','eda_inspect',{sheet:true})).frame);
  const receipt=await call('WIRE','eda_wiring',{...input,sheet,resumeBranches:partial});
  if(receipt.wiringVerified!==true||receipt.issues?.length||receipt.unresolved||receipt.singlePinNets?.length)
    throw Error('恢复后网络核对未通过');
  if(receipt.sheetVerified!==true)throw Error('恢复后图框核对未通过');
}

type Point={x:number;y:number};
type BranchPin=Point & {side?:string};

function matchesBranch(name:string,points:Point[],at:BranchPin){
  if((points.length!==2&&points.length!==3)||!points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)))return false;
  const onPin=(p:Point)=>p.x===at.x&&p.y===at.y;
  const first=points[0],last=points.at(-1)!;
  const end=onPin(first)?last:onPin(last)?first:null;
  if(!end)return false;
  const side=at.side?.toLowerCase();
  if(points.length===2){
    if(side===undefined)return (end.x===at.x||end.y===at.y)&&branchLengths.includes(Math.abs(end.x-at.x)+Math.abs(end.y-at.y));
    if(!['left','right','top','bottom'].includes(side))return false;
    return branchLengths.some(length=>{
      const [dx,dy]=outward(side,length);
      return at.x+dx===end.x&&at.y+dy===end.y;
    });
  }
  const direction=powerDirection(name);
  if(!direction||(side!=='left'&&side!=='right'))return false;
  const corner=points[1];
  return corner.y===at.y&&corner.x===end.x&&end.y===at.y+direction*STUB_LENGTH&&
    branchLengths.some(length=>corner.x===at.x+(side==='left'?-length:length));
}

export function verifiedBranches(expected:PinNet[],observed:PinNet[],wires:{net:string;points:Point[]}[],pins:Map<string,{geom:BranchPin}>){
  const done=new Set<string>(),matched=new Set<unknown>();
  for(const net of observed)for(const pin of net.pins){
    if(done.has(pin)||!expected.some(n=>n.name===net.name&&n.pins.includes(pin)))
      throw Error('已有引脚归属不符 '+pin);
    const at=pins.get(pin)?.geom;
    const matches=wires.filter(w=>w.net===net.name&&at&&matchesBranch(net.name,w.points,at));
    if(matches.length!==1||matched.has(matches[0]))throw Error('无法核实已有支线 '+pin);
    matched.add(matches[0]);
    done.add(pin);
  }
  if(!done.size||done.size!==wires.length)throw Error('存在未确认的线段');
  return done;
}
