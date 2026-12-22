import {sheetCapacity,type DesignPlan} from './open-design.ts';

type Part=DesignPlan['parts'][number];
type Bounds={minX:number;maxX:number;minY:number;maxY:number};
type Point={x:number;y:number};

// Planning precedes device lookup. Roles guide placement only, never connectivity.
function zone({ref,query,purpose}:Part){
  if(/^(U|IC|MCU)\d/.test(ref))
    return /主控|单片机|\bMCU\b|STM32|ESP32|RP2040/i.test(ref+' '+query+' '+purpose)?'controller':'core';
  if(/复位|启动|NRST|RESET|BOOT/i.test(purpose))return 'control';
  if(/^C\d/.test(ref)&&/去耦|旁路|电源|滤波|decoupl|bypass|VDD|VCC/i.test(purpose))return 'supply';
  if(/输入|供电|\b(IN|VIN|INPUT)\b/i.test(purpose))return 'input';
  if(/输出|调试|指示灯|\b(OUT|VOUT|OUTPUT|SWD)\b/i.test(purpose))return 'output';
  return 'other';
}

// Bounds already exclude the drawing frame and title block. Keep space for pin stubs and labels.
export function sheetPositions(parts:DesignPlan['parts'],bounds:Bounds):Point[]{
  const {minX,maxX,minY,maxY}=bounds;
  const width=maxX-minX,height=maxY-minY;
  const gapX=220,gapY=160,margin=75;
  const maxCols=1+Math.floor((width-2*margin)/gapX);
  const maxRows=1+Math.floor((height-2*margin)/gapY);
  const n=parts.length;
  const noRoom='单页可用区域不足，请先拆分功能模块';
  if(![minX,maxX,minY,maxY,width,height].every(Number.isFinite)||maxCols<1||maxRows<1||
      !n||n>sheetCapacity||n>maxCols*maxRows)throw Error(noRoom);

  const order=['controller','core','input','output','supply','control','other'];
  const ranked=parts.map((p,index)=>({index,ref:p.ref,role:zone(p)})).sort((a,b)=>
    order.indexOf(a.role)-order.indexOf(b.role)||a.ref.localeCompare(b.ref,'en',{numeric:true}));
  // Prefer an odd grid for a central IC, with extra vertical room around long symbols.
  const core=ranked.some(p=>p.role==='controller'||p.role==='core');
  let cols=Math.max(Math.ceil(n/maxRows),Math.ceil(Math.sqrt(n*1.25)));
  if(core&&cols%2===0)cols++;
  cols=Math.min(cols,maxCols);
  let rows=Math.ceil(n/cols);
  if(core&&rows%2===0&&rows<maxRows)rows++;
  const dy=rows<=3&&height>=2*margin+(rows-1)*200?200:gapY;
  const spanX=(cols-1)*gapX,spanY=(rows-1)*dy;
  const left=Math.max(minX+margin,Math.floor((minX+(width-spanX)/2)/10)*10);
  const bottom=Math.max(minY+margin,Math.floor((minY+(height-spanY)/2-15)/10)*10);
  const slots=Array.from({length:cols*rows},(_,i)=>({x:left+i%cols*gapX,y:bottom+Math.floor(i/cols)*dy}));
  const positions:Point[]=[];
  for(const {index,role} of ranked){
    const x=left+(role==='input'?0:role==='output'?spanX:spanX/2);
    const y=bottom+(role==='control'?0:role==='supply'?spanY:spanY/2);
    const distance=(p:Point)=>Math.abs(p.x-x)+(role==='supply'||role==='control'?cols:1)*Math.abs(p.y-y);
    slots.sort((a,b)=>distance(a)-distance(b));
    const pick=slots.shift();
    if(!pick)throw Error(noRoom);
    positions[index]=pick;
    if(role==='controller'){
      if(Math.min(pick.x-minX,maxX-pick.x)<140||Math.min(pick.y-minY,maxY-pick.y)<165)throw Error(noRoom);
      for(let i=slots.length-1;i>=0;i--)
        if(slots[i].x===pick.x&&Math.abs(slots[i].y-pick.y)<200)slots.splice(i,1);
    }
  }
  return positions;
}
