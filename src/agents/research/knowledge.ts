import {compileFilter,experiment} from './filter.ts'
import {auditFilter} from './filter-audit.ts'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join,relative,resolve,sep} from 'node:path'
import {auditCanProject,auditLogicProject} from './can-audit.ts'

type Hit={name:string,lcsc:string}
type Official=Hit&{libraryKind:string,pads:number}
type Pattern={spec:string,pins:string[],source:string}
const hash=(data:string)=>createHash('sha256').update(data).digest('hex')
const valid=(k:string,h:Hit)=>/^C\d+$/.test(h.lcsc)&&!!h.name&&(h.lcsc===k||h.name===k)
const read=(file:string)=>JSON.parse(readFileSync(file,'utf8'))
const filterKey='rc-lowpass-v1:'+hash(JSON.stringify(experiment))
export class Knowledge{
  private root:string
  private clock:()=>number
  constructor(dir=join(homedir(),'.lceda-agent','knowledge-v1'),clock=Date.now){
    mkdirSync(dir,{recursive:true,mode:0o700})
    this.root=realpathSync(dir)
    this.clock=clock
    const rel=relative(resolve(import.meta.dirname,'../../..'),this.root)
    assert(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep),'local storage must be outside repository')
  }
  private path(key:string){return join(this.root,hash(key)+'.json')}
  private get(key:string){
    try{
      const file=this.path(key)
      const stat=lstatSync(file)
      if(!stat.isFile()||stat.size>65536)return
      const {body,digest}=read(file)
      if(body.key===key&&hash(JSON.stringify(body))===digest)return body.data
    }catch{return}
  }
  private put(key:string,data:unknown){
    const body={key,data},temp=join(this.root,randomUUID())
    writeFileSync(temp,JSON.stringify({body,digest:hash(JSON.stringify(body))}),{flag:'wx',mode:0o600})
    renameSync(temp,this.path(key))
  }
  remember(keyword:string,h:Hit,official:Official,time=this.clock()){
    assert(valid(keyword,h)&&official.libraryKind==='official'&&official.pads>0&&
      official.name===h.name&&official.lcsc===h.lcsc)
    const key='official:'+keyword
    if(this.get(key)?.time>time)return
    this.put(key,{name:h.name,lcsc:h.lcsc,time})
  }
  lookup(keyword:string):Hit|undefined{
    const h=this.get('official:'+keyword)
    if(h&&Number.isFinite(h.time)&&this.clock()>=h.time&&this.clock()-h.time<7*86400000&&valid(keyword,h))
      return {name:h.name,lcsc:h.lcsc}
  }
  experience(spec:string):Pattern[]{
    const records=this.get('pattern:'+spec)
    return Array.isArray(records)?records.filter(p=>p.spec===spec&&typeof p.source==='string'&&
      Array.isArray(p.pins)&&p.pins.every((x:string)=>['signal','ground','supply'].includes(x))):[]
  }
  reuseFilter(){
    const prior=this.get(filterKey)
    if(!prior)return
    const {design,wiring}=compileFilter(prior.proposal)
    assert.equal(prior.source,hash(JSON.stringify(['rc-lowpass-v1',design,wiring])))
    return prior
  }
  learn(root:string){
    const plan=read(join(root,'generated.json'))
    const eda=(name:string)=>read(join(root,'eda',name+'.json'))
    const rules=plan.research.rules
    if(rules==='can-middle-v1')auditCanProject(root)
    else if(rules==='cross-v1')auditLogicProject(root,plan.research.device)
    else if(rules==='rc-lowpass-v1')auditFilter(root)
    else throw Error('unsupported evidence')
    const source=hash(JSON.stringify([rules,plan.design,plan.wiring]))
    const nets=eda('reopened')
    const first=rules==='rc-lowpass-v1'?5:6
    const detail=eda(first+'-FOOTPRINT').r.data.details
    const time=lstatSync(join(root,'eda',first+'-FOOTPRINT.json')).mtimeMs
    const patterns:Pattern[]=[]
    const writes:(()=>void)[]=[]
    for(let i=first+1;i<=first+4;i++){
      const placed=eda(i+'-PLACE').r.data
      const part=plan.design.parts.find((p:{ref:string})=>p.ref===placed.designator)
      const d=detail.find((d:Record<string,string>)=>d.lcsc===placed.lcsc&&d.deviceName===placed.deviceName)
      assert(d&&part)
      const hit={name:d.deviceName,lcsc:d.lcsc}
      assert(valid(part.query,hit)&&d.libraryKind==='official'&&d.pads>0)
      writes.push(()=>this.remember(part.query,hit,{...hit,libraryKind:d.libraryKind,pads:d.pads},time))
      const pins=placed.pins.slice().sort((a:{number:string},b:{number:string})=>Number(a.number)-Number(b.number))
        .map((p:{number:string})=>nets.find((n:{pins:string[]})=>n.pins.includes(part.ref+'.'+p.number))?.name)
      if(pins.includes(undefined))continue
      const pattern={spec:part.purpose,source,pins:pins.map((v:string)=>v==='GND'?'ground':v==='VCC'?'supply':'signal')}
      patterns.push(pattern)
    }
    if(rules==='rc-lowpass-v1'){
      assert.deepEqual(read(join(root,'request.json')).input.experiment,experiment)
      const {attempt}=read(join(root,'accepted.json'))
      assert(Number.isInteger(attempt)&&attempt>=1&&attempt<=3)
      const proposal=JSON.parse(read(join(root,'attempt-'+attempt+'.json')).content)
      const {design,wiring,audit}=compileFilter(proposal)
      assert.deepEqual(design,plan.design)
      assert.deepEqual(wiring,plan.wiring)
      assert.equal(plan.research.approval,hash(JSON.stringify({design,wiring,audit})))
      this.put(filterKey,{source,proposal})
    }
    for(const write of writes)write()
    for(const pattern of patterns){
      const prior=this.experience(pattern.spec).filter(p=>p.source!==source||JSON.stringify(p.pins)!==JSON.stringify(pattern.pins))
      this.put('pattern:'+pattern.spec,[pattern,...prior].slice(0,16))
    }
    return patterns.length
  }
}
