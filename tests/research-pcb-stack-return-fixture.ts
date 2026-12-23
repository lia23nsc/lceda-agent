import assert from 'node:assert/strict'
import {planStack,type StackPlan} from '../src/agents/research/pcb-stack.ts'
import type {StackRouteInput} from '../src/agents/research/pcb-stack-route-plan.ts'
import {verifyStackReturn,type StackReturnObservation} from '../src/agents/research/pcb-stack-return.ts'
import type {PcbPart} from '../src/agents/research/pcb-transfer.ts'

export const box=(x:number,y:number,u:number,v:number)=>[x,y,'L',u,y,u,v,x,v,x,y]
export function stackReturnFixture(){
  const factory=planStack({profile:'JLC04161H-7628',ground:'RET',roles:[{kind:'signal',reference:2},{kind:'ground'},
    {kind:'ground'},{kind:'signal',reference:3}],rules:{via:'through',finish:'ENIG',signalMil:7,powerMil:12,groundMil:10,
      clearanceMil:6,edgeMil:12,stepMil:5,viaHoleMil:15,viaDiameterMil:30}})
  assert(factory.ok)
  const plan:StackPlan={...factory.value,verification:'electrical'}
  function part(ref:string,x:number,y:number,nets:string[],layer:1|2=1):PcbPart{
    return {ref,id:ref,x,y,rotation:0,layer,footprintUuid:'f'+ref,
      bbox:{minX:x-20,minY:y-20,maxX:x+20,maxY:y+20+50*(nets.length-1)},
      pads:nets.map((net,i)=>({number:String(i+1),id:ref+'p'+i,net,x,y:y+i*50,w:20,h:20,rotation:0,layer,
        shape:'RECT',hole:null,plated:false}))}
  }
  const parts=[part('U1',410,100,['RET','SUP']),part('C1',470,100,['RET','SUP']),
    part('J1',350,100,['RET']),part('A1',65,200,['SIG']),part('A2',350,200,['SIG'],2)]
  Object.assign(parts[2].pads[0],{layer:12,w:38,h:38,hole:18,plated:true,shape:'ELLIPSE'})
  const input:StackRouteInput={placement:{snapshot:{parts,projectId:'proj',schematicUuid:'sch',pcbUuid:'pcb',unit:'mil',
    layers:{layerCount:4,activeCopper:[1,2,15,16],copperOrder:[1,15,16,2],issue:null}},moves:[],ports:[],keepouts:[],thermal:[],checks:[],
    capacitors:[{supply:'SUP',ground:'RET',powerPins:['U1.2','C1.2'],returnPins:['U1.1','C1.1'],maxMm:4}]},
    board:{minX:0,minY:0,maxX:560,maxY:380,marginMil:20,gapMil:8,maxBypassMm:4,minThermalMm:10},
    supplyNets:['SUP'],differentialPairs:[],maxReturnMil:80,minNeckMil:6}
  const wire=(id:string,net:string,x1:number,x2:number,y:number,width:number,layer:1|2=1)=>({id,net,layer,x1,x2,y1:y,y2:y,width})
  const via=(id:string,net:string,y:number)=>({id,net,x:200,y,diameter:30,hole:15,type:0,blind:'',copperSpan:[1,15,16,2]})
  const observed:StackReturnObservation={lines:[wire('t','SIG',65,200,200,7),wire('b','SIG',200,350,200,7,2),
    wire('g','RET',350,410,100,10),wire('h','RET',410,470,100,10),wire('s','SUP',410,470,150,12)],
    vias:[via('v','SIG',200)],stitches:[via('z','RET',255)],
    pours:[15,16].map(layer=>({id:'o'+layer,name:'return-'+layer,layer,net:'RET',lineWidth:7,priority:0,
      fillMethod:'solid',preserveSilos:false,source:box(12,12,548,368)})),
    poured:[15,16].map(layer=>({id:'p'+layer,parent:'o'+layer,layer,
      fills:[{id:'f'+layer,fill:true,lineWidth:0,path:[box(12,12,548,368),box(179,221,221,179)]}]}))}
  return {plan,input,observed,part,wire,run:()=>verifyStackReturn(plan,input,observed)}
}
