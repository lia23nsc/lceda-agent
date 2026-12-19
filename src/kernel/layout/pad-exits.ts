import {lineLineDistance,padLineDistance,pointSegmentDistance} from '../checker/geometry.ts';
type Pad={net:string;layer:number;x:number;y:number;w:number;h:number;angle:number;pin?:string};
type Line={net:string;layer:number;x1:number;y1:number;x2:number;y2:number};

// Inspect the segment crossing the pad boundary, including bends inside the pad.
// This is a routing style check, independent of the editor's clearance DRC.
export function inspectExits(pads:Pad[],lines:Line[]) {
  let checked=0,unknown=0;
  const diagonal:Array<{net:string;x:number;y:number}>=[];
  for(const p of pads) {
    if(!p.net) continue;
    if(![p.x,p.y,p.angle,p.w,p.h].every(Number.isFinite) || p.w<=0 || p.h<=0){unknown++;continue}
    const a=p.angle*Math.PI/180,cos=Math.cos(a),sin=Math.sin(a);
    const local=(x:number,y:number)=>[(x-p.x)*cos+(y-p.y)*sin,(y-p.y)*cos-(x-p.x)*sin] as const;
    const inside=([x,y]:readonly number[])=>Math.abs(x!)<=p.w/2+0.01 && Math.abs(y!)<=p.h/2+0.01;
    let found=false;
    for(const l of lines) {
      if(l.net!==p.net || (p.layer!==12 && p.layer!==l.layer) ||
         ![l.x1,l.x2,l.y1,l.y2].every(Number.isFinite)) continue;
      const start=local(l.x1,l.y1),end=local(l.x2,l.y2);
      if(inside(start)===inside(end)) continue;
      checked++;found=true;
      if(Math.min(Math.abs(start[0]-end[0]),Math.abs(start[1]-end[1]))>0.01)
        diagonal.push({net:p.net,x:p.x,y:p.y});
    }
    if(!found) unknown++;
  }
  return {checked,unknown,diagonal};
}


type Copper=Line & {id:string;width:number};
export type RouteGeometry={pads:Pad[];lines:Copper[];vias:Array<{x:number;y:number;diameter:number;net:string}>};

// Preserve both endpoints and use axis / 45° / axis paths. Never move a branch point.
export function straighten({pads,lines,vias}:RouteGeometry) {
  const edits:Array<{id:string;segments:Copper[]}>=[];
  const copper=[...lines];
  for(const line of lines) {
    const {id,x1,y1,x2,y2,layer,net,width}=line;
    if(!id||!net||![1,2].includes(layer)||!(width>0)||!inspectExits(pads,[line]).diagonal.length) continue;
    const dx=x2-x1,dy=y2-y1;
    const branches=lines.some(l=>l!==line && l.net===net && l.layer===layer &&
      [[l.x1,l.y1],[l.x2,l.y2]].some(([x,y])=>pointSegmentDistance(x!,y!,x1,y1,x2,y2)<0.01 &&
        Math.min(Math.hypot(x!-x1,y!-y1),Math.hypot(x!-x2,y!-y2))>0.01));
    if(branches || vias.some(v=>v.net===net && pointSegmentDistance(v.x,v.y,x1,y1,x2,y2)<0.01 &&
      Math.min(Math.hypot(v.x-x1,v.y-y1),Math.hypot(v.x-x2,v.y-y2))>0.01)) continue;
    const clear=(s:Copper)=>{
      const trace={...s,layerId:layer,netName:net};
      return !copper.some(l=>l.layer===layer && l.net!==net &&
        lineLineDistance(trace,{...l,netName:l.net,layerId:layer})<6) &&
        !pads.some(p=>{
          if(p.net===net || ![layer,12].includes(p.layer))return false;
          const swap=Math.abs(p.angle%180)===90;
          return padLineDistance({...p,num:'',layerId:p.layer,netName:p.net,shape:'RECT',
            w:swap?p.h:p.w,h:swap?p.w:p.h},trace)<6;
        }) && !vias.some(v=>v.net!==net &&
          pointSegmentDistance(v.x,v.y,s.x1,s.y1,s.x2,s.y2)<6+(v.diameter+width)/2);
    };
    for(let d=Math.max(0,Math.min(Math.abs(dx),Math.abs(dy))-width);d>=0;d=d===0?-1:Math.max(0,d-2)){
      const x=Math.sign(dx)*d,y=Math.sign(dy)*d;
      const variants=[[[x2-x,y1],[x2,y1+y]],[[x1,y2-y],[x1+x,y2]]];
      for(const turns of variants){
        const pts=[[x1,y1],...turns,[x2,y2]];
        const segments=pts.slice(1).map(([a,b],i)=>({...line,x1:pts[i]![0]!,y1:pts[i]![1]!,x2:a!,y2:b!}))
          .filter(s=>Math.hypot(s.x1-s.x2,s.y1-s.y2)>0.01);
        if(inspectExits(pads,segments).diagonal.length || !segments.every(clear)) continue;
        edits.push({id,segments});copper.push(...segments);
        break;
      }
      if(edits.at(-1)?.id===id) break;
    }
  }
  return edits;
}
