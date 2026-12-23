import {exact,reject,type Gate} from './fact.ts'
import type {VerifiedDesign} from './placed.ts'

type Declaration={name:string,positiveNet:string,negativeNet:string}
const required=()=>reject('DIFFERENTIAL_REQUIRED','/pcb/pairs','research','检测到差分信号，请核对配对、极性、叠层阻抗、间距和偏斜限制，普通布线已停止')
const unverified=()=>reject('DIFFERENTIAL_UNVERIFIED','/pcb/pairs','operator','无法核实差分对登记或极性，请核对工程及已写入的铜线，禁止重放')

// Kept in the same SDK invocation as the write. A CLI exception loses the reason,
// so return a typed stop to the host without interpolating any project data.
export const singleEndedGuard=`
  let pairs;
  try{pairs=await eda.pcb_Drc.getAllDifferentialPairs()}catch{throw pairUnknown}
  if(Array.isArray(pairs)?pairs.length:pairs&&typeof pairs==='object'&&Object.keys(pairs).length)throw pairFound;
  if(!Array.isArray(pairs))throw pairUnknown;`

class PairStop extends Error{
  gate:ReturnType<typeof required>
  constructor(gate:ReturnType<typeof required>){super('pair');this.gate=gate}
}
export function pairFailure(error:unknown){return error instanceof PairStop?error.gate:undefined}
export async function readSingleEnded(read:(code:string)=>Promise<unknown>,code:string){
  const data=await read(`const pairFound={},pairUnknown={};try{${code}}catch(e){
    if(e===pairFound||e===pairUnknown)return {pairStop:e===pairFound?'found':'unknown'};
    throw e;
  }`)
  if(exact(data,'pairStop'))throw new PairStop(data.pairStop==='found'?required():unverified())
  return data
}

/** A coupon owns exactly one registered pair. Never infer its polarity from the net names. */
export function checkPairDeclaration(raw:unknown,expected:Declaration):Gate<null>{
  const rows=Array.isArray(raw)?raw:raw&&typeof raw==='object'?Object.values(raw):[]
  const [p]=rows
  if(rows.length!==1||!exact(p,'name,positiveNet,negativeNet')||
    !Object.values(p).every(s=>typeof s==='string'&&s.trim()===s&&s)||p.positiveNet===p.negativeNet||
    p.name!==expected.name||p.positiveNet!==expected.positiveNet||p.negativeNet!==expected.negativeNet)return unverified()
  return {ok:true,value:null,warnings:[]}
}

const aliases=(s:string)=>s.normalize('NFKC').toUpperCase().replace(/[−–]/g,'-').replace(/\s+/g,'').split(/[/,|;()]/).filter(Boolean)
const rails=new Set(['V','VIN','VBAT','BAT','VBUS','VOUT','VCC','VDD','VSS','VS','VSYS','VDDIO','AVDD','DVDD','GND'])
const lanes=new Set(['DQS','REFCLK','MDI','DPAUX','SSTX','SSRX','TX','TXD','RX','RXD','PET','PER'])
const qualifiedLanes=new Set([...lanes,'CLK','CK','TXC','DATA','D','IN','OUT','A','B','C'])

// Names flag a need for review. They never establish polarity, impedance or the allowable skew.
function pairSignal(n:string,names:Set<string>){
  // Strip separators in RS-422_TX, preserving a minus before a lane number in TX-3.
  const id=n.replace(/_|-(?!\d*$)/g,'')
  if(/^(?:USB(?:\d+(?:\.\d+)?)?(?:FS|HS|OTGFS|OTGHS)?)?D(?:[PMN+\-]|PLUS|MINUS)\d*$/.test(id)||
    /^(?:CAN(?:FD)?\d*(?:H|L|HIGH|LOW)|RS(?:485|422)\d*[ABYZ])$/.test(id)||
    /^(?:差分(?:正|负|对|信号)?|DIFF(?:ERENTIAL)?(?:POSITIVE|NEGATIVE|[PN+\-])?)$/.test(id))return true
  const stem=id.replace(/\d*[+\-PN]\d*$/,'')
  if(stem!==id){
    const lane=stem.replace(/^(?:LVDS|MIPI(?:CSI|DSI)?|CSI|DSI|PCIE|HDMI|USB|ETH|SATA|TMDS|RS485|RS422|DDR|SGMII)\d*/,'')
    if((stem===lane?lanes:qualifiedLanes).has(lane))return true
  }
  const pair=/^(.+?)(_P|_N|\+|-)(\d*)$/.exec(n)
  if(!pair||rails.has(pair[1])||/^\d+(?:\.\d+)?V\d*$/.test(pair[1]))return false
  const other=pair[2]==='_P'?'_N':pair[2]==='_N'?'_P':pair[2]==='+'?'-':'+'
  return names.has(pair[1]+other+pair[3])
}
export function requiresPairRouting(labels:Iterable<string>){
  const names=new Set(Array.from(labels,aliases).flat())
  for(const n of names)if(pairSignal(n,names))return true
  return false
}

/** Only connected pins count. Unused data pins on a power-only USB connector stay out. */
export function checkSingleEnded({wiring,mapping}:VerifiedDesign['compiled']):Gate<null>{
  const active=new Set(wiring.nets.flatMap(n=>n.pins))
  if(requiresPairRouting(wiring.nets.map(n=>n.name)))return required()
  for(const [ref,c] of mapping){
    // Compare a connected pin to the whole reviewed package, including its open mate.
    const pins=c.pins.map(p=>({key:ref+'.'+p.number,names:[...aliases(p.label),...aliases(p.role)]}))
    const all=new Set(pins.flatMap(p=>p.names)),part=c.purpose+' '+c.query
    // compileCan uses H/L on the bus side and TX/RX for the single-ended host.
    const can=/\bCAN(?:[-_ ]?FD)?\d*\b/i.test(part)||['TX','RX','H','L','VCC','GND'].every(n=>all.has(n))
    const rs=/RS[-_ ]?(485|422)/i.test(part)||['DI','RO','DE','A','B'].every(n=>all.has(n))
    for(const pin of pins)if(active.has(pin.key)&&pin.names.some(n=>pairSignal(n,all)||
      can&&/^[HL]$/.test(n)||rs&&/^[ABYZ]$/.test(n)))return required()
  }
  return {ok:true,value:null,warnings:[]}
}
