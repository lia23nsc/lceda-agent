export function fixturePads(kind:'resistor'|'capacitor'|'regulator'|'connector'|'mcu'|'qfn'|'bga'){
  const points:Array<[number,number]>=[];
  if(kind==='bga'){
    for(let i=0;i<64;i++) points.push([(i%8)*20,Math.floor(i/8)*20]);
  }else if(kind==='qfn'||kind==='mcu'){
    const n=kind==='qfn'?8:16;
    for(let side=0;side<4;side++){
      for(let i=0;i<n;i++){
        const a=i*24,b=n*24;
        points.push(side===0?[a,0]:side===1?[b,a]:side===2?[b-a,b]:[0,b-a]);
      }
    }
  }else if(kind==='regulator'){
    points.push([-20,0],[20,0],[0,40]);
  }else{
    for(let i=0;i<(kind==='connector'?6:2);i++) points.push([i*40,0]);
  }
  return points.map(([x,y],i)=>({num:String(i+1),x,y,w:12,h:12,net:'N'+i,angle:0,layer:1}));
}
