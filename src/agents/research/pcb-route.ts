import {reject,type Gate} from './fact.ts'
import {routeArea,splitBranches,verifyRoutes,type Copper,type RouteInput,type RoutePlan,type Site} from './pcb-route-check.ts'
import {connect} from './pcb-route-grid.ts'

export {verifyRoutes,type Trace,type Via,type Copper,type RouteInput,type RoutePlan,type RouteRules} from './pcb-route-check.ts'

/** Prioritise local supply/return pairs, then connect each net with a shortest-edge tree. */
export function planRoutes(input:RouteInput):Gate<RoutePlan>{
  let path='/routes'
  try{
    const area=routeArea(input),{repair,placement}=input
    const keep=(t:{net:string})=>!repair?.nets.includes(t.net)
    const retained:Copper=repair?{lines:repair.prior.lines.filter(keep),vias:repair.prior.vias.filter(keep)}:{lines:[],vias:[]}
    const order=repair?[...repair.nets]:[...area.nets.keys()].sort((a,b)=>area.width(b)-area.width(a))
    const local=placement.capacitors.flatMap(c=>[c.powerPins,c.returnPins]).map(pair=>pair.map(pin=>area.sites.get(pin)!))
    // A failed net gets a second chance ahead of the other movable nets, without touching fixed copper.
    for(let attempt=0;attempt<Math.min(order.length,4);attempt++){
      const copper=structuredClone(retained),group=new Map(area.pads.map(p=>[p,p.num]))
      const add=(a:Site,b:Site,critical:boolean)=>{
        path='/routes/'+a.netName+'/'+a.num+'/'+b.num
        const result=connect(area,copper,a,b,critical)
        if(!result)return false
        const x=group.get(a)!,y=group.get(b)!
        for(const [p,n] of group)if(n===x)group.set(p,y)
        copper.lines.push(...result.lines);copper.vias.push(...result.vias)
        return true
      }
      const first=new Map<Site,Site>()
      for(const [a,b] of local)if(order.includes(a.netName)){
        if(!add(first.get(a)??a,b,true))return reject('ROUTE_BLOCKED',path,'proposal','去耦引脚无法在同一面直出，请调整器件布局')
        if(!first.has(a))first.set(a,b)
      }
      const failed=order.find(net=>{
        const sites=area.nets.get(net)!
        const edges=sites.flatMap((a,i)=>sites.slice(i+1).map(b=>({a,b,d:Math.hypot(a.x-b.x,a.y-b.y)}))).sort((a,b)=>a.d-b.d)
        for(const {a,b} of edges)if(group.get(a)!==group.get(b)&&!add(a,b,false))return true
        return false
      })
      if(!failed){
        copper.lines=[...retained.lines,...splitBranches(copper.lines.slice(retained.lines.length))]
        return verifyRoutes(input,copper)
      }
      if(failed===order[0])break
      order.splice(order.indexOf(failed),1);order.unshift(failed)
    }
    return reject('ROUTE_BLOCKED',path,'proposal','指定板框和间距下未找到通路，请调整布局或重布受阻网络')
  }catch{return reject('ROUTE_INVALID',path,'proposal','需核准的双层布局、线宽、间距、孔径、板框和去耦约束')}
}
