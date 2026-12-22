/** Only user spans can constrain selection. Keep UTF-16 offsets into the original conversation. */
type Claim<T>={value:T;start:number;end:number;quote:string};
export type DesignBrief=ReturnType<typeof designBrief>;
const amended=/(?:改为|改用|换成|改成|更正为|修正为)\s*$/;
const negative=/(?:不使用|不用|不要|不需要|禁用|禁止使用|禁止|排除|不能用)\s*$/;
const question=/^\s*待答问题\d+[：:].*$/gm;

export function designBrief(goal:string){
  if(typeof goal!=='string'||!goal.trim()||goal.length>3000)throw Error('需求需在 1–3000 字内');
  const userGoal=goal.replace(question,s=>' '.repeat(s.length));
  const conflicts:string[]=[],missing:string[]=[];
  const locks:Claim<string>[]=[],excluded:Claim<string>[]=[],interfaces:Claim<string>[]=[];
  const values={inputMv:[] as Claim<number>[],outputMv:[] as Claim<number>[],loadMa:[] as Claim<number>[],layers:[] as Claim<number>[]};
  const claim=<T>(m:RegExpExecArray,value:T)=>({value,start:m.index,end:m.index+m[0].length,quote:m[0]});
  const before=(i:number)=>userGoal.slice(Math.max(0,i-32),i).split(/[\n。，,；;]/).at(-1)!.trimEnd();
  const record=(key:keyof typeof values,m:RegExpExecArray,n:number)=>{
    const field=values[key];
    if(amended.test(before(m.index)))field.length=0;
    if(!field.some(f=>f.value===n))field.push(claim(m,n));
  };
  for(const m of userGoal.matchAll(/(?<![\w.])\d+(?:\.\d+)?\s*(m?[VA])(?![a-z0-9])/gi)){
    const left=before(m.index),right=userGoal.slice(m.index+m[0].length).trimStart();
    if(/[-~～–—至到±+]$/.test(left)||/^[-~～–—至到±]/.test(right)||negative.test(left))continue;
    const n=Number.parseFloat(m[0])*(m[1]!.length===2?1:1000);
    if(!Number.isSafeInteger(n)||n<=0)continue;
    const label=left.replace(amended,'').replace(/[:：为是约\s]+$/,'');
    if(/A$/i.test(m[0])){
      if(/输入(?:电流)?$/.test(label)||/^输入/.test(right))continue;
      if(/(?:负载|输出|电流|最大|带载)$/.test(label)||/^(?:负载|输出|电流)/.test(right))record('loadMa',m,n);
    }else if(/输出(?:电压)?$|VOUT$/i.test(label)||/^输出/.test(right))record('outputMv',m,n);
    else if(/(?:输入|供电|电源)(?:电压)?$|VIN$/i.test(label)||/^(?:输入|供电|单电源|电源)/.test(right))record('inputMv',m,n);
  }
  for(const m of userGoal.matchAll(/(\d+|双|二|四|六|八|十)\s*层/g)){
    const n=Number(m[1])||'零一二三四五六七八九十'.indexOf(m[1]!.replace('双','二'));
    if(!negative.test(before(m.index)))record('layers',m,n);
  }
  for(const m of userGoal.matchAll(/\b(?:I[²2]C|SPI|UART|CAN(?:-?FD)?|SWD|USB(?:-C)?)\b/gi)){
    const value=m[0].toUpperCase().replace('²','2');
    if(!negative.test(before(m.index))&&!interfaces.some(x=>x.value===value))interfaces.push(claim(m,value));
  }
  for(const m of userGoal.matchAll(/(?<![\w.-])[A-Z0-9][A-Z0-9.-]{2,48}[A-Z0-9](?![\w.-])/gi)){
    const code=m[0].toUpperCase(),left=before(m.index);
    if(!/\d/.test(code)||!/[A-Z]/.test(code)||/^\d+(?:\.\d+)?(?:MV|MA|V|A|NF|UF|MHZ|KHZ)$/.test(code)||
      /^(?:(?:T?SOT|SC)-?\d+-\d+|(?:T?SSOP|SOIC|L?QFP|QFN)-?\d+)$/.test(code))continue;
    const lock=/(?:指定|锁定|必须用|必须使用|选用|采用|使用|型号|料号|订货号|物料号)[为是：:\s]*$/.test(left);
    const excludedHere=negative.test(left);
    if(!lock&&!excludedHere&&!amended.test(left)&&!/^C\d{4,}$/.test(code)&&
      !(/^STM32[A-Z0-9]{6,}$/.test(code)&&!/底板/.test(userGoal)))continue;
    if(!excludedHere&&amended.test(left)){
      if(locks.length>1)conflicts.push('请明确要替换的原型号。');
      else locks.length=0;
    }
    const list=excludedHere?excluded:locks;
    if(!list.some(f=>f.value===code))list.push(claim(m,code));
  }
  if(locks.some(l=>excluded.some(x=>x.value===l.value)))conflicts.push('指定料号同时被禁用，请核对。');
  function single(key:keyof typeof values,label:string){
    if(values[key].length>1){conflicts.push(label+'有多个值，请说明对应模块及最终要求。');return;}
    return values[key][0];
  }
  const inputMv=single('inputMv','输入电压'),outputMv=single('outputMv','输出电压');
  const loadMa=single('loadMa','负载电流'),layers=single('layers','铜层数');
  if(/稳压|降压|升压|\bLDO\b|DC-?DC/i.test(userGoal)){
    if(!inputMv)missing.push('请提供输入电压。');
    if(!outputMv)missing.push('请提供输出电压。');
    if(!loadMa)missing.push('请提供最大负载电流。');
  }
  return {userGoal,locks,excluded,interfaces,inputMv,outputMv,loadMa,layers,conflicts,missing};
}

export function checkPartRequirements(b:DesignBrief,parts:readonly {query:string}[]){
  const queries=parts.map(p=>p.query.trim().toUpperCase());
  for(const {value} of b.locks)if(!queries.includes(value))throw Error('对应器件的 query 只能写用户指定的完整料号 '+value);
  for(const {value} of b.excluded)if(queries.includes(value))throw Error('移除用户禁用的料号 '+value);
}

export function acceptsDevice(b:DesignBrief,query:string,name:string,lcsc:string){
  const ids=[name.trim().toUpperCase(),lcsc];
  return !b.excluded.some(f=>ids.includes(f.value))&&
    b.locks.every(f=>f.value!==query.trim().toUpperCase()||ids.includes(f.value));
}
