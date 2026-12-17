import {clusterLayout,type LayoutNode} from './cluster.ts';

// Pack the regulator and bypass capacitors before applying global clearances.
export function regulatorLayout(nodes:LayoutNode[],weights:Map<string,number>,gap:number) {
  const get=(id:string)=>{
    const matches=nodes.filter(n=>n.id===id);
    if(matches.length!==1) throw Error('Missing or duplicate '+id);
    return matches[0]!;
  };
  const u=get('U1'),input=get('C1'),output=get('C2');
  const spacing=28; // mil between pad bounding boxes
  const width=u.w+2*(Math.max(input.w,output.w)+spacing);
  const group={id:u.id,w:width,h:Math.max(u.h,input.h,output.h)};
  const result=clusterLayout(nodes.filter(n=>n!==input && n!==output).map(n=>n===u?group:n),weights,gap);
  const center=result.pos.get(u.id)!;
  for (const [cap,direction] of [[input,1],[output,-1]] as const) {
    result.pos.set(cap.id,{x:center.x+direction*((u.w+cap.w)/2+spacing),y:center.y});
  }
  return result;
}

export function closeCaps(rows:Array<{des:string;x:number;y:number}>) {
  const point=(d:string)=>rows.find(p=>p.des===d);
  const u=point('U1');
  return !!u && ['C1','C2'].every(d=>{
    const p=point(d);
    if (!p) return false;
    const mm=Math.hypot(u.x-p.x,u.y-p.y)*0.0254;
    return mm>0 && mm<=5;
  });
}
