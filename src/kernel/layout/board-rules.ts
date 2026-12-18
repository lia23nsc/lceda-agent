type Edges=Record<'left'|'right'|'top'|'bottom',number>;
type Part={ref:string;device:string;footprint:string;side:string;rotation:number;edgeMm:Edges};
type Pad={pin?:string;net:string;x:number;y:number;layer:number};
export type CopperEvidence={lines:{net:string;width:number}[];pads:Pad[]};
type Socket={ref:string;device:string;footprint:string;side:string;rotation:number;edge:string;faceMm:number;
  minOverhangMm:number;maxOverhangMm:number;openingMm:number};
export type BoardRules={
  connectors:Socket[];
  rails:{net:string;minMil:number|null}[];
  capacitors:{supply:string;ground:string;powerPins:string[];returnPins:string[];maxMm:number|null}[];
};
const positive=(n:number)=>Number.isFinite(n)&&n>0;
const named=(s:string)=>typeof s==='string'&&!!s.trim();
export function compactCopper({lines,pads}:CopperEvidence){
  const widths=new Map<string,number>();
  for(const {net,width} of lines){
    if(named(net)) widths.set(net,Math.min(widths.get(net)??Infinity,positive(width)?width:0));
  }
  const evidence={lines:Array.from(widths,([net,width])=>({net,width})),
    pads:pads.filter(p=>p.pin).map(({pin,net,x,y,layer})=>({pin,net,x,y,layer}))};
  return evidence;
}
function requireRule(ok:boolean){
  if(!ok) throw Error('无效的审板规则，请检查字段、网络、引脚和单位');
}

export function auditBoard(parts:Part[],copper:CopperEvidence|undefined,rules:BoardRules){
  const results:{check:string;status:'pass'|'fail'|'unknown';measured:number|null;reason:string}[]=[];
  function record(check:string,ok:boolean|null,measured:number|null,reason:string){
    results.push({check,status:ok===null?'unknown':ok?'pass':'fail',measured,reason});
  }
  requireRule([rules.connectors,rules.rails,rules.capacitors].every(Array.isArray) &&
    Object.keys(rules).length===3 && rules.connectors.length+rules.rails.length+rules.capacitors.length>0);
  for(const r of rules.connectors){
    requireRule(named(r.ref)&&named(r.device)&&named(r.footprint)&&['T','B'].includes(r.side)&&[0,90,180,270].includes(r.rotation)
      && ['top','bottom','left','right'].includes(r.edge)&&positive(r.faceMm)&&positive(r.openingMm)
      && Number.isFinite(r.minOverhangMm)&&Number.isFinite(r.maxOverhangMm)&&r.minOverhangMm<=r.maxOverhangMm);
    const matches=parts.filter(p=>p.ref===r.ref);
    const p=matches[0],key=r.ref+' overhangMm';
    if(matches.length!==1||!p||p.device!==r.device||p.footprint!==r.footprint||!Number.isFinite(p.rotation)||!['T','B'].includes(p.side)){
      record(key,null,null,'缺少唯一匹配型号、面别或旋转角');
      continue;
    }
    if(p.side!==r.side||((p.rotation%360)+360)%360!==r.rotation){
      record(key,false,null,'面别或朝向不符');
      continue;
    }
    const e=p.edgeMm;
    const room=['top','bottom'].includes(r.edge)?Math.min(e.left,e.right):Math.min(e.top,e.bottom);
    const overhang=Number((r.faceMm-e[r.edge as keyof Edges]).toFixed(6));
    const fits=room*2>=r.openingMm;
    record(key,fits&&overhang>=r.minOverhangMm&&overhang<=r.maxOverhangMm,overhang,
      fits?'插接面相对指定板边的突出量':'居中开口超出板角');
  }
  for(const {net,minMil} of rules.rails){
    requireRule(named(net)&&(minMil===null||positive(minMil)));
    const widths=copper?.lines.filter(l=>l.net===net).map(l=>l.width);
    const width=widths?.length&&widths.every(positive)?widths.reduce((a,b)=>Math.min(a,b)):null;
    record(net+' widthMil',width===null||minMil===null?null:width>=minMil,width,
      width===null?'缺少有效铜线宽度':minMil===null?'待指定最小线宽':'最窄线段');
  }
  for(const {supply,ground,powerPins,returnPins,maxMm} of rules.capacitors){
    requireRule(named(supply)&&named(ground)&&supply!==ground&&(maxMm===null||positive(maxMm))
      && [powerPins,returnPins].every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(named))
      && new Set([...powerPins,...returnPins]).size===4
      && [...powerPins,...returnPins].every(pin=>/^[^.]+\.[^.]+$/.test(pin))
      && powerPins.every((pin,i)=>pin.split('.')[0]===returnPins[i]!.split('.')[0])
      && powerPins[0]!.split('.')[0]!==powerPins[1]!.split('.')[0]);
    for(const [net,pair] of [[supply,powerPins],[ground,returnPins]] as const){
      const key=pair.join(' → ')+' distanceMm';
      const [a,b]=pair.map(pin=>{
        const hits=copper?.pads.filter(p=>p.pin===pin);
        return hits?.length===1?hits[0]:undefined;
      });
      if(!a||!b||![a.x,a.y,b.x,b.y].every(Number.isFinite)||!named(a.net)||!named(b.net)){
        record(key,null,null,'缺少唯一焊盘坐标或网络');
      }else if(a.net!==net||b.net!==net){
        record(key,false,null,'焊盘网络不匹配');
      }else{
        const distance=Math.hypot(a.x-b.x,a.y-b.y)*0.0254;
        const same=a.layer===b.layer&&[1,2].includes(a.layer);
        record(key,maxMm===null?null:distance>maxMm?false:same?true:null,distance,
          !same?'跨层或层未知，仅有平面距离':maxMm===null?'待指定距离上限':'同层焊盘中心直线距离');
      }
    }
  }
  return results;
}
