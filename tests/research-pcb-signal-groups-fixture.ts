import assert from 'node:assert/strict'
import {compileProposal,type Candidate} from '../src/agents/research/compile.ts'
import type {EvidenceV1} from '../src/agents/research/device.ts'
import type {PinAllocation} from '../src/agents/research/pin-resources.ts'
import type {SupportMatch} from '../src/agents/research/support-library.ts'
import type {SystemMatch} from '../src/agents/research/system-library.ts'
import {shtDigest} from '../src/agents/research/review.ts'

// The net names and package numbers are deliberately unrelated to the compiler's usual names.
export function signalGroupFixture(change:Record<string,string>={},i2c:'I2C1'|'I2C2'='I2C2',rail='VIN',ground='RETURN'){
  const evidence:EvidenceV1[]=[],library=new Map<string,SystemMatch>(),candidates:Candidate[]=[],parts:PinAllocation['part'][]=[]
  function record(field:string,raw:string,locator:string){
    const id='doc/'+field
    evidence.push({id,documentId:'doc',kind:'manufacturer',field,raw,locator,page:1,unit:null,conditions:[],inputs:[]})
    return id
  }
  function add(ref:string,nets:string[],device:'controller'|'sensor'|SupportMatch['rating'],labels?:string[]){
    const id='K'+(library.size+1),deviceUuid='D'+ref,identity={manufacturer:'Test',mpn:'Test'+ref,package:'demo'}
    const source=device==='controller'?'doc':device==='sensor'?shtDigest:deviceUuid
    const pins=nets.map((_,i)=>({number:String(i+1),name:labels?.[i]??String(i+1)}))
    const d={...identity,deviceUuid,libraryUuid:'lib',symbolUuid:'S'+ref,footprintUuid:'F'+ref,lcsc:'C70'+id.slice(1),pads:pins.length,pins}
    library.set(ref,typeof device==='string'?{...d,kind:device,sha256:source}:{...d,rating:device})
    const values=nets.map((n,i)=>change[ref+'.'+(i+1)]??n)
    candidates.push({id,identity,source,query:identity.mpn,purpose:'测试',pins:pins.map(({number,name},i)=>({number,label:name,
      policy:'connect',role:values[i],evidenceIds:[device==='controller'?record('pins/'+number,name,'Table 5 demo #'+number):source]}))})
    parts.push({ref,spec:id,pins:Object.fromEntries(values.map((n,i)=>[i+1,n]))})
  }
  const ports={pitchMm:2.54,power:['GND','VCC'],reset:['GND','NRST'],debug:['SWCLK','GND','SWDIO','VCC']}
  const meta={source:'library',description:'test'} as const
  const header=(count:number)=>({...meta,kind:'header',count,pitchMm:2.54,ratedMa:200,ratedMv:null} as const)
  const resistor=(ohm:number)=>({...meta,kind:'resistor',ohm,tolerancePct:1,ratedMw:100,ratedMv:50000} as const)
  const cap={...meta,kind:'bypass',nf:100,ratedMv:6300,tolerancePct:10,dielectric:'X7R'} as const
  add('U7',['BUS_A','BUS_B','WIRE_A','WIRE_B','RST','MODE',rail,ground],'controller',
    ['PX4','PX3','PX2','PX1','NRST','BOOT0','VDD_1','VSS_1'])
  add('U6',['BUS_B','BUS_A',rail,ground],'sensor',['SDA','SCL','VDD','VSS'])
  add('J9',[ground,rail],header(2));add('J6',['WIRE_B',ground,'WIRE_A',rail],header(4));add('J2',[ground,'RST'],header(2))
  add('R4',[rail,'BUS_A'],resistor(4700));add('R5',['BUS_B',rail],resistor(4700));add('R6',[ground,'MODE'],resistor(10000))
  add('C8',['RST',ground],cap);add('C7',[ground,rail],cap)
  add('C6',[ground,rail],cap)
  const assignments:PinAllocation['assignments']=[]
  function assign(kind:'I2C'|'SWD',instance:string,pins:Record<string,string>){
    const evidenceIds=Object.entries(pins).flatMap(([role,pin])=>['doc/pins/'+pin,
      record(instance+'/'+role,kind==='SWD'?role:instance+'_'+role,'Table 5 '+candidates[0].pins[Number(pin)-1].label)])
    assignments.push({id:kind,kind,instance,group:'DEFAULT',mux:{},pins,evidenceIds})
  }
  assign('SWD','SWD',{SWDIO:'3',SWCLK:'4'});assign('I2C',i2c,{SCL:'1',SDA:'2'})
  const compiled=compileProposal({parts},{candidates,check:()=>({ok:true,value:structuredClone(assignments),warnings:[]})})
  assert(compiled.ok,JSON.stringify([change,compiled.ok?null:compiled.issues]))
  const allocation=structuredClone({part:parts[0],candidate:candidates[0],assignments})
  const supply={minMv:3200,maxMv:3400,limitMa:50}
  const rails=[{ref:'J9',rail:rail,...supply,loadMa:30,remainingMa:20,evidenceIds:[]}]
  const loads=['U6','U7'].map(ref=>({ref,rail:rail,loadMa:15,lowerHeadroomMv:50,upperHeadroomMv:50,evidenceIds:[]}))
  return {design:{compiled:compiled.value,library},evidence,allocation,power:{budget:{rails,loads,regulators:[],caps:['C7','C6'],branches:[]}},
    request:{mode:{i2c,swd:true,boot:'flash'} as const,supply,ports,pullupOhm:4700,bootOhm:10000}}
}
