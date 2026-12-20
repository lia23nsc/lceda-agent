import {reject} from './fact.ts'
type Logic={high:number,low:number,max:number,vih:number,vil:number,limit:number}
type Chip=Logic & {minMv:number,maxMv:number,maxRate:number,vio:{min:number,max:number}|null}
type Request={boardMv:number,logicMv:number,bitRate:number,controller:boolean,fd:boolean,isolated:boolean,
  protection:string,position:string,termination:string,impedanceOhm:number,allowedDeviationPct:number,
  onboardTerminationPresentElsewhere:boolean,startup:string}
type Nets={txd:string,rxd:string,canh:string,canl:string,ground:string,startup:string,
  termination:{a:string,b:string,ohm:number,tolerancePct:number}[]}
function valid(l:Logic){
  return l&&[l.high,l.low,l.max,l.vih,l.vil,l.limit].every(n=>Number.isFinite(n)&&n>=0)&&
    l.max>=l.high&&l.high>l.low&&l.limit>=l.vih&&l.vih>l.vil
}
function drives(a:Logic,b:Logic){
  return a.high>=b.vih&&a.low<=b.vil&&a.max<=b.limit
}
export function checkCanNode(r:Request,host:Logic,d:Chip,c:Nets){
  if(r.fd!==false||r.controller!==false||r.isolated!==false||r.protection!=='none'||!['fixed','none'].includes(r.termination))
    return reject('UNSUPPORTED','/options','user','仅支持非隔离经典 CAN 收发器')
  if(!valid(host)||!valid(d)||![r.boardMv,r.logicMv,r.bitRate,d.minMv,d.maxMv,d.maxRate].every(v=>Number.isFinite(v)&&v>0))
    return reject('SOURCE_UNVERIFIED','/logic','research','缺双方电平或额定范围')
  if(!drives(host,d))return reject('ELECTRICAL','/TXD','research','控制器输出不满足输入门限')
  if(!drives(d,host))return reject('ELECTRICAL','/RXD','research','接收端电平不兼容')
  if(r.boardMv<d.minMv||r.boardMv>d.maxMv||r.bitRate>d.maxRate||
    (d.vio!==null&&!(d.vio&&r.logicMv>=d.vio.min&&r.logicMv<=d.vio.max)))
    return reject('ELECTRICAL','/power','research','电压或速率超限')
  if(c.txd!=='TX'||c.rxd!=='RX'||c.canh!=='H'||c.canl!=='L'||c.ground!=='GND'||
    !['normal','standby'].includes(r.startup)||c.startup!==r.startup)
    return reject('ELECTRICAL','/connections','proposal','检查端口极性、接地和模式')
  const exists=r.onboardTerminationPresentElsewhere
  const required=r.position==='end'&&!exists
  if(!['end','middle'].includes(r.position)||typeof exists!=='boolean'||(r.position==='middle'&&exists)||
    required!==(r.termination==='fixed'))return reject('NEED_INPUT','/position','user','位置与终端策略冲突')
  if(c.termination.length!==Number(required))return reject('ELECTRICAL','/termination','proposal','终端数量不符')
  if(required){
    const t=c.termination[0],z=r.impedanceOhm,a=r.allowedDeviationPct/100,b=t.tolerancePct/100
    if(!(z>0&&Number.isFinite(z)&&a>=0&&a<1))return reject('SOURCE_UNVERIFIED','/impedance','research','缺阻抗条件')
    if(!((t.a==='H'&&t.b==='L'||t.a==='L'&&t.b==='H')&&b>=0&&b<1&&
      t.ohm*(1-b)>=z*(1-a)&&t.ohm*(1+b)<=z*(1+a)))
      return reject('ELECTRICAL','/termination','proposal','终端连接或阻值不符')
  }
  return {ok:true as const,value:{required,txMarginMv:host.high-d.vih,rxMarginMv:d.high-host.vih},warnings:[]}
}
