import {pullupRange} from '../bus.ts'
import {reject} from './fact.ts'
type Pull={line:'SDA'|'SCL',ohm:number,tolerancePct:number,railMv:number}
type Node={id:string,address:number,railMv:number,riseNs:number,sinkMa:number,lowMv:number}
export function checkI2cSegment(request:{capPf:number,external:Pull[]|null},nodes:Node[],pullups:Pull[]){
  if(!request.external||!nodes.length)return reject('NEED_INPUT','/external','user','确认主机上拉和节点')
  if(new Set(nodes.map(n=>n.address)).size!==nodes.length)return reject('ELECTRICAL','/addresses','proposal','地址冲突')
  const rail=nodes[0].railMv
  if(new Set(nodes.map(n=>n.id)).size!==nodes.length||nodes.some(n=>!n.id||!Number.isInteger(n.address)||
    n.address<0||n.address>127||n.railMv!==rail))return reject('INPUT_INVALID','/nodes','research','重复节点、跨域或非法地址')
  const all=[...request.external,...pullups]
  if(all.some(p=>!['SDA','SCL'].includes(p.line)||p.railMv!==rail||!Number.isFinite(p.ohm)||p.ohm<=0||
    !(p.tolerancePct>=0&&p.tolerancePct<100)))return reject('INPUT_INVALID','/pullups','research','电阻参数或供电域不符')
  try{
    const ranges=nodes.map(n=>pullupRange({volts:rail/1000,capPf:request.capPf,riseNs:n.riseNs,sinkMa:n.sinkMa,lowV:n.lowMv/1000}))
    const lower=Math.max(...ranges.map(r=>r.min)),upper=Math.min(...ranges.map(r=>r.max))
    const line=(name:Pull['line'])=>{
      const parts=all.filter(p=>p.line===name)
      const parallel=(sign:number)=>1/parts.reduce((sum,p)=>sum+1/(p.ohm*(1+sign*p.tolerancePct/100)),0)
      return {min:parallel(-1),max:parallel(1),lower,upper,unit:'ohm'}
    }
    const value={SDA:line('SDA'),SCL:line('SCL')}
    for(const [k,v] of Object.entries(value))if(v.min<lower||v.max>upper)
      return reject('ELECTRICAL','/pullups/'+k,'proposal','等效阻值超出 '+lower+' 至 '+upper+' Ω')
    return {ok:true as const,value,warnings:[]}
  }catch{return reject('ELECTRICAL','/bus','research','总线参数无效或范围为空')}
}
