import {analyzeLayers,type LayerReadback} from '../../lceda/pcb-layers.ts'
import {exact,reject,type Gate,type Issue} from './fact.ts'

// Source 1 is a rendered snapshot. Sources 2 and 3 are the manufacturer's HTML tables.
const sources=[
  {url:'https://tools.jlc.com/jlcTools/#/impedanceDefaultTemplate',sha256:'d2281abbda2bc36f5e779600cf581e3edd4011f5846a1f1194b54699e0959990'},
  {url:'https://jlcpcb.com/impedance',sha256:'da68f942d8aa27814ec0352f8f28ada5d832247c63a432f20e935706ff7e791d'},
  {url:'https://jlcpcb.com/capabilities/Capabilities',sha256:'7f4f2d1502d5030c0f2f86fe2363a5060b4becc82615df73eb35cad695cdf886'},
  {url:'https://jlcpcb.com/help/article/pcb-via-covering',sha256:'6b3020750090d169ecd3c15b8affa41f74efc932595fc9be159f689ae766faed'},
]
const dk={'PP 7628':4.4,'PP 3313':4.1,'PP 2116':4.16,Core:4.6}
const dielectric=(material:keyof typeof dk,mm:number)=>({material,mm,dk:dk[material]})
const core=(mm:number)=>dielectric('Core',mm)
const outer=dielectric('PP 7628',0.2104),inner=dielectric('PP 7628',0.2028),thin=dielectric('PP 3313',0.0994)
// Pressed dielectric thickness, excluding copper. Each specific order row overrides the generic table.
const profiles={
  'JLC04161H-7628':{finishedMm:1.59,gaps:[outer,core(1.065),outer]},
  'JLC06161H-3313':{finishedMm:1.54,gaps:[thin,core(0.55),dielectric('PP 2116',0.1088),core(0.55),thin]},
  'JLC08161H-7628':{finishedMm:1.59,gaps:[outer,core(0.2),inner,core(0.2),inner,core(0.2),outer]},
}
// Rigid FR4, CNC routed outline, standard through vias. Separate drilled-hole and copper edge limits.
const limits={traceMm:0.09,spaceMm:0.09,padToTraceMm:0.1,smdGapMm:0.15,smdSideMm:0.25,edgeMm:0.2,
  viaHoleMm:0.15,viaDiameterMm:0.25,viaRingMm:0.05,viaToCopperMm:0.2,pthRingMm:0.15,innerPthToCopperMm:0.3,outerPthToTraceMm:0.28,
  viaToViaHoleMm:0.2,padToPadHoleMm:0.45,maxFilledHoleMm:0.5}
type Role={kind:'signal',reference:number}|{kind:'ground'}|{kind:'power',net:string}
export type StackInput={
  profile:keyof typeof profiles,ground:string,roles:Role[],
  rules:{signalMil:number,powerMil:number,groundMil:number,clearanceMil:number,edgeMil:number,viaHoleMil:number,
    viaDiameterMil:number,stepMil:number,via:'through',finish:'ENIG'|'OSP'|'HASL'}
}
export type StackPlan={
  verification:'factory'|'copper'|'electrical',
  order:{profile:StackInput['profile'],thicknessMm:number,outerOz:number,innerOz:number,finishedMm:number,tolerancePct:number},
  rules:StackInput['rules'],limits:typeof limits,sources:typeof sources,laminateMm:number,viaRingMm:number,
  copper:{position:number,layerId:number,mm:number,role:Role['kind'],referenceId:number|null,net:string|null}[],
  dielectrics:ReturnType<typeof dielectric>[]
}
const netName=(s:unknown)=>typeof s==='string'&&s.length>0&&s.trim()===s
const mm=(mil:number)=>mil*0.0254
// The factory table reports mil to two decimal places. Finished-board tolerance is unrelated.
export const sameThickness=(actualMm:number,targetMm:number)=>Number.isFinite(actualMm)&&Math.abs(actualMm-targetMm)<=mm(0.005)+1e-10

/** The profile selects the actual order. References are 1-based physical positions, never numeric SDK layer order. */
export function planStack(input:StackInput):Gate<StackPlan>{
  if(!exact(input,'profile,ground,roles,rules')||typeof input.profile!=='string'||!Object.hasOwn(profiles,input.profile))
    return reject('STACK_PROFILE','/profile','research','需要已核实的板厂叠层编号',[sources[0].sha256])
  const {profile,roles,ground,rules:r}=input,{finishedMm,gaps}=profiles[profile],n=gaps.length+1
  if(!netName(ground)||!Array.isArray(roles)||roles.length!==n)
    return reject('STACK_ROLES','/roles','proposal',`需要明确地网和 ${n} 个物理层的用途`)
  const ids=[1,...Array.from({length:n-2},(_,i)=>15+i),2]
  const copper:StackPlan['copper']=[]
  for(const [i,role] of roles.entries()){
    const outside=i===0||i===n-1
    if(!(exact(role,'kind,reference')&&role.kind==='signal'&&Number.isInteger(role.reference)&&
      Math.abs(role.reference-i-1)===1&&roles[role.reference-1]?.kind==='ground'||
      !outside&&(exact(role,'kind')&&role.kind==='ground'||exact(role,'kind,net')&&role.kind==='power'&&netName(role.net)&&role.net!==ground)))
      return reject('STACK_REFERENCE',`/roles/${i}`,'proposal',`L${i+1} 用途不符，外层需布线，信号层需指定相邻地平面`)
    copper.push({position:i+1,layerId:ids[i],mm:outside?0.035:0.0152,role:role.kind,
      referenceId:role.kind==='signal'?ids[role.reference-1]:null,net:role.kind==='ground'?ground:role.kind==='power'?role.net:null})
  }
  const ruleError=(path:string,message:string)=>reject('STACK_RULE',`/rules/${path}`,'proposal',message,[sources[2].sha256])
  if(!exact(r,'signalMil,powerMil,groundMil,clearanceMil,edgeMil,viaHoleMil,viaDiameterMil,stepMil,via,finish')||
    r.via!=='through'||!['ENIG','OSP','HASL'].includes(r.finish)||n>=6&&r.finish==='HASL')
    return ruleError('','需完整通孔规则和适用表面工艺，六层及以上不可喷锡')
  const minimum={signalMil:limits.traceMm,powerMil:limits.traceMm,groundMil:limits.traceMm,clearanceMil:limits.smdGapMm,
    viaHoleMil:limits.viaHoleMm,viaDiameterMil:limits.viaDiameterMm,edgeMil:limits.edgeMm,stepMil:0}
  for(const k of Object.keys(minimum) as (keyof typeof minimum)[]){
    if(!Number.isFinite(r[k])||r[k]<=0||mm(r[k])+1e-10<minimum[k])return ruleError(k,`需要正值且至少 ${minimum[k]} mm`)
  }
  const viaRingMm=mm(r.viaDiameterMil-r.viaHoleMil)/2
  if(viaRingMm+1e-10<limits.viaRingMm||mm(r.viaHoleMil)>=6.3)
    return ruleError('viaDiameterMil','机械通孔单边孔环至少 0.05 mm，孔径须小于 6.3 mm')
  const warnings:Issue[]=[]
  if(n>=6&&mm(r.viaHoleMil)>limits.maxFilledHoleMm+1e-10)
    return reject('STACK_RULE','/rules/viaHoleMil','proposal','六层以上默认填孔工艺孔径不超过 0.5 mm',[sources[2].sha256,sources[3].sha256])
  if(n>=6&&mm(r.viaDiameterMil)>0.55)warnings.push({code:'VIA_FINISH',path:'/rules/viaDiameterMil',level:'warn',remedy:'operator',
    message:'焊环外径超过 0.55 mm，下单前请核实板厂填孔直径定义及适用范围',evidenceIds:[sources[2].sha256,sources[3].sha256]})
  if(mm(r.viaHoleMil)<0.2||viaRingMm<0.075)warnings.push({code:'VIA_MARGIN',path:'/rules',level:'warn',remedy:'proposal',
    message:'板厂建议过孔孔径至少 0.2 mm，单边孔环至少 0.075 mm',evidenceIds:[sources[2].sha256]})
  const laminateMm=Number([...copper,...gaps].reduce((s,v)=>s+v.mm,0).toFixed(4))
  return {ok:true,value:{verification:'factory',order:{profile,thicknessMm:1.6,outerOz:1,innerOz:0.5,finishedMm,tolerancePct:10},
    rules:{...r},viaRingMm,laminateMm,copper,dielectrics:gaps.map(d=>({...d})),limits:{...limits},sources:sources.map(s=>({...s}))},warnings}
}

/** Positive copper only. A pass maps layer IDs for geometry but says nothing about dielectric properties. */
export function verifyStackOrder(input:StackInput,raw:LayerReadback):Gate<StackPlan>{
  const planned=planStack(input)
  if(!planned.ok)return planned
  const {copper}=planned.value,{layers,count,stackup}=raw??{}
  const rows=(stackup as {layers?:unknown})?.layers
  if(!Array.isArray(layers)||!Array.isArray(rows)||[...layers].some(l=>!Number.isSafeInteger(l?.id))||
    new Set(layers.map(l=>l.id)).size!==layers.length||[...rows].some(l=>!Number.isSafeInteger(l?.layerId)||!Number.isSafeInteger(l?.zIndex))||
    new Set(rows.map(l=>l.layerId)).size!==rows.length)
    return reject('STACK_COPPER','/stackup/layers','operator','层号需唯一，物理层序需为整数')
  const seen=analyzeLayers(raw)
  if(seen.issue||count!==copper.length||!seen.activeCopper||
    !copper.every(({layerId},i)=>seen.copperOrder?.[i]===layerId&&
      layers.find(l=>l.id===layerId)?.type==='SIGNAL'&&
      rows.find(l=>l?.kind==='copper'&&l.layerId===layerId)?.layerType===(layerId===1?'TOP':layerId===2?'BOTTOM':'SIGNAL')))
    return reject('STACK_COPPER','/stackup/layers','operator',seen.issue??'铜层数量、启用正片层或物理层序与订货映射不符',[sources[0].sha256])
  planned.value.verification='copper'
  return planned
}

/** Compare each copper and dielectric to published values. Mask is included in SDK total only.
 * Neither this check nor the layer map establishes impedance, finished thickness or ground continuity. */
export function verifyStack(input:StackInput,raw:LayerReadback):Gate<StackPlan>{
  const checked=verifyStackOrder(input,raw)
  if(!checked.ok)return checked
  const {unit,layers,totalThickness}=raw.stackup as {unit:string,layers:Record<string,unknown>[],totalThickness:number}
  if(unit!=='mil'&&unit!=='mm')return reject('STACK_UNIT','/stackup/unit','operator','需实测的 mm 或 mil 叠层单位')
  const {copper,dielectrics}=checked.value,scale=unit==='mil'?0.0254:1,issues:Issue[]=[]
  const fail=(code:string,path:string,message:string,source=0)=>issues.push({code,path:'/stackup/'+path,remedy:'operator' as const,
    message,level:'block' as const,evidenceIds:[sources[source].sha256]})
  const process=[3,7,5,6,8,4]
  let prev=-Infinity,seq=0,sum=0,processIndex=-1
  for(const [i,l] of layers.entries()){
    const path=`layers/${i}`
    if(typeof l.zIndex!=='number'||l.zIndex<=prev)fail('STACK_SEQUENCE',path,'图层 ID 和物理顺序需唯一且按从顶至底排列')
    if(typeof l.zIndex==='number')prev=l.zIndex
    const actual=typeof l.thickness==='number'?l.thickness*scale:NaN
    sum+=actual
    if(l.kind==='other'){
      const options:Record<number,string>=seq===0?{3:'TOP_SILK',7:'TOP_PASTE_MASK',5:'TOP_SOLDER_MASK'}:
        {4:'BOT_SILK',8:'BOT_PASTE_MASK',6:'BOT_SOLDER_MASK'}
      if(!Number.isFinite(actual)||actual<0||seq>0&&seq<2*copper.length-1||typeof l.layerId!=='number'||
        typeof l.layerType!=='string'||options[l.layerId]!==l.layerType||process.indexOf(l.layerId)<=processIndex)
        fail('STACK_SEQUENCE',path,'外部工艺层无效或位于铜层间')
      if(typeof l.layerId==='number')processIndex=process.indexOf(l.layerId)
      continue
    }
    const j=Math.floor(seq/2),gap=seq++%2===1,expected=gap?dielectrics[j]:copper[j]
    // The observed physical records start at 361, distinct from the SDK's selectable layer enum.
    if(!expected||(gap?l.kind!=='dielectric'||l.layerType!=='SUBSTRATE'||l.layerId!==361+j:
      l.kind!=='copper'||l.layerId!==copper[j].layerId)){
      fail('STACK_SEQUENCE',path,'需按订货图逐层交替提供铜与介质')
      continue
    }
    if(!sameThickness(actual,expected.mm))
      fail('STACK_THICKNESS',path+'/thickness',`期望 ${expected.mm} mm，读回 ${Number.isFinite(actual)?actual.toFixed(6):'未知'} mm`)
    if(!gap)continue
    const d=dielectrics[j]
    if(l.material!==d.material)fail('STACK_MATERIAL',path+'/material',`未确认 ${d.material} 介质`)
    if(l.permittivity!==d.dk)fail('STACK_DK',path+'/permittivity',`期望 ${d.material} 的 Dk 为 ${d.dk}`,1)
  }
  if(seq!==2*copper.length-1)fail('STACK_SEQUENCE','layers','叠层行数不完整')
  if(!Number.isFinite(totalThickness)||!Number.isFinite(sum)||Math.abs(totalThickness*scale-sum)>1e-6)
    fail('STACK_TOTAL','totalThickness','读回总厚与所有图层厚度和不符')
  if(issues.length)return {ok:false,issues}
  checked.value.verification='electrical'
  return checked
}
