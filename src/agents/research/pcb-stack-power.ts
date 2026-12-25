import assert from 'node:assert/strict'
import type {StackRouteInput} from './pcb-stack-route-plan.ts'
import type {Via} from './pcb-route-check.ts'
import type {StackPlan} from './pcb-stack.ts'

/** Supported whole-plane assignments, in physical order. Reference and stack
 * dimensions are independently checked by stackRouting or verifyStackSeed. */
export function stackPlaneTopology(plan:StackPlan){
  assert(['sggs','sgppgs','sgpggpgs'].includes(plan.copper.map(c=>c.role[0]).join('')))
  const inner=plan.copper.slice(1,-1).map(({layerId:layer,role,net})=>{
    assert(net&&role!=='signal')
    return {layer,role,net}
  })
  const ground=inner[0].net,supplies=[...new Set(inner.filter(p=>p.role==='power').map(p=>p.net))]
  assert(inner.every(p=>p.role!=='ground'||p.net===ground)&&supplies.length<=1&&!supplies.includes(ground))
  return {inner,ground,supplies}
}

export function stackPlanes(plan:StackPlan,input:StackRouteInput){
  const {placement:{snapshot,capacitors},supplyNets}=input,{inner,ground,supplies}=stackPlaneTopology(plan)
  assert(Object.keys(input).every(k=>['placement','board','differentialPairs','supplyNets','maxReturnMil','minNeckMil','maxDetourMil'].includes(k)))
  const copperOrder=plan.copper.map(c=>c.layerId),layerCount=copperOrder.length
  assert.deepEqual(snapshot.layers,{layerCount,copperOrder,activeCopper:[...copperOrder].sort((a,b)=>a-b),issue:null})
  assert(capacitors.length&&capacitors.every(c=>c.ground===ground))
  assert(Array.isArray(supplyNets)&&supplyNets.length===new Set(supplyNets).size)
  assert.deepEqual(new Set(supplyNets),new Set(capacitors.map(c=>c.supply)))
  if(supplies.length)assert.deepEqual(supplyNets,supplies)
  return inner
}

/** Only routed barrels can connect an inner net to the surface circuit.
 * Added ground stitches are deliberately excluded from this preflight. */
export function planeAnchors(input:StackRouteInput,vias:Via[],planes:ReturnType<typeof stackPlanes>){
  const pads=input.placement.snapshot.parts.flatMap(p=>p.pads.filter(a=>a.layer===12&&a.plated&&a.hole))
  const missing=new Set(planes.map(p=>p.net))
  for(const p of [...pads,...vias])if(planes.some(a=>a.net===p.net)){
    const diameter='diameter' in p?p.diameter:Math.min(p.w,p.h)
    if((diameter-p.hole!)/2<input.minNeckMil)return false
    missing.delete(p.net)
  }
  return missing.size===0
}
