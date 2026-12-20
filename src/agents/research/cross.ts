import assert from 'node:assert/strict'
import {exact} from './fact.ts'
import {parsePlan,validateWiring,type PinMap} from '../open-design.ts'
import {catalog,type Component} from '../circuit.ts'
import {official} from './discover.ts'

export function orderLink(page:string,html:string){
  const base=new URL(page)
  assert(official(base,['www.ti.com']))
  const path=/^\/product\/([A-Z0-9-]+)\/part-details\/([A-Z0-9-]+)$/.exec(base.pathname)
  assert(path)
  const [,family,mpn]=path
  const rows=[...html.matchAll(/content="([A-Z0-9-]+) - [^"]*? in an? ([^"]+?) package with (\d+) pins"/gi)]
    .filter(m=>m[1]===mpn)
  assert(rows.length&&rows.every(m=>m[2]===rows[0][2]&&m[3]===rows[0][3]),'missing or ambiguous order identity')
  const pkg=rows[0][2],code=pkg.match(/\(([A-Z0-9]+)\)$/)?.[1]
  assert(code&&mpn.startsWith(family+code),'package mismatch')
  const urls=new Set<string>()
  for(const m of html.matchAll(/href="([^"]*\/lit\/gpn\/[^"]+)"/gi)){
    const u=new URL(m[1],base)
    if(official(u,['www.ti.com'])&&u.pathname.toUpperCase()==='/LIT/GPN/'+family)urls.add(u.origin+u.pathname)
  }
  assert.equal(urls.size,1,'unique official datasheet required')
  return {mpn,family,pkg,code,count:Number(rows[0][3]),url:[...urls][0]}
}
export type Reading={pins:string[],minV:number,maxV:number,nf:number,logic:string,drive:string}
export function compareReadings(a:Reading,b:Reading){
  assert.deepEqual(a,b,'source readings disagree')
  assert(exact(a,'pins,minV,maxV,nf,logic,drive'))
  assert([a.minV,a.maxV,a.nf].every(v=>Number.isFinite(v)&&v>0)&&a.minV<a.maxV)
  assert(Array.isArray(a.pins)&&a.pins.length&&a.pins.every(x=>typeof x==='string'&&x.trim()))
  return a
}
export function checkPinLabels(expected:string[],actual:PinMap['pins']){
  assert.equal(actual.length,expected.length)
  expected.forEach((label,i)=>{
    const p=actual.find(p=>String(p.number)===String(i+1))
    assert.equal(p?.name?.trim().toUpperCase(),label.toUpperCase(),'pin mismatch '+(i+1))
  })
}
export function checkGate(raw:unknown,model:string,f:Reading){
  assert(f.minV<=3.3&&f.maxV>=3.3&&f.nf===100&&f.logic==='AND'&&f.drive==='push-pull')
  assert.deepEqual([...f.pins].sort(),['A','B','GND','VCC','Y'])
  const roles=new Map([[model,f.pins],['HDR4',['VCC','GND','A','B']],['HDR2',['Y','GND']],['100nF',['VCC','GND']]])
  assert(Array.isArray(raw)&&raw.length===roles.size)
  const parts:Component[]=raw
  const nets=new Map<string,string[]>(),maps:PinMap[]=[]
  for(const p of parts){
    assert(exact(p,'ref,spec,pins')&&typeof p.ref==='string')
    const expected=roles.get(p.spec)
    assert(expected&&roles.delete(p.spec),'part outside reviewed set')
    const cap=p.spec==='100nF'
    assert(p.ref.startsWith(cap?'C':p.spec===model?'U':'J'))
    assert(exact(p.pins,expected.map((_,i)=>i+1).join(',')))
    const seq=expected.map((_,i)=>p.pins[i+1])
    assert.deepEqual(cap?seq.slice().sort():seq,cap?expected.slice().sort():expected,'connection mismatch '+p.ref)
    maps.push({ref:p.ref,pins:expected.map((name,i)=>({name:p.spec===model?name:String(i+1),number:String(i+1)}))})
    seq.forEach((n,i)=>nets.set(n,[...(nets.get(n)??[]),p.ref+'.'+(i+1)]))
  }
  const wiring={nets:[...nets].map(([name,pins])=>({name,pins})),unused:[]}
  validateWiring(wiring,maps)
  const design=parsePlan({title:'Logic interface',modules:['3.3 V logic'],questions:[],
    parts:parts.map(p=>({ref:p.ref,purpose:p.spec,query:p.spec===model?model:catalog[p.spec]}))})
  return {design,wiring}
}

type Page={page:number,text:string}
export type Row={page:number,line:number,text:string}
export function evidenceRows(pages:Page[],family:string){
  assert(pages.length&&pages.every((p,i)=>p.page===i+1&&typeof p.text==='string'))
  assert(pages.slice(0,3).some(p=>p.text.toUpperCase().includes(family)),'unrelated PDF')
  const rows:Row[]=[]
  for(const p of pages){
    const lines=p.text.split(/\r?\n/).map(s=>s.trim().replace(/\s+/g,' '))
    const seen=new Set<number>()
    for(const [i,s] of lines.entries()){
      if(!/pin functions|pin configuration|pin attributes|pin description|\b(?:A|B|Y|VCC|GND)\s+\d\b|\b\d\s+(?:A|B|Y|VCC|GND)\b|supply voltage|operating voltage|bypass|decoupl|[0-9]\s*[- ]?(?:µ|μ|u|n)F\b|\bAND gate|positive[- ]AND|push.pull|function table|logic diagram|recommended operating conditions|DBV\b/i.test(s))continue
      for(let j=Math.max(0,i-2);j<=Math.min(i+4,lines.length-1);j++){
        if(!seen.has(j)&&lines[j]&&lines[j].length<350){
          seen.add(j)
          rows.push({page:p.page,line:j+1,text:lines[j]})
        }
      }
    }
  }
  return rows.slice(0,240)
}
// Resolve citations independently of the model's row guesses, including split PDF lines.
export function locateProof(r:Reading,pages:Page[],code:string){
  compareReadings(r,r)
  assert(/^[A-Z0-9]+$/.test(code))
  const rows=pages.flatMap(p=>p.text.split(/\r?\n/).map((s,i)=>({page:p.page,line:i+1,text:s.trim().replace(/\s+/g,' ')}))).filter(x=>x.text)
  const find=(test:(s:string,i:number)=>boolean,key:string)=>{
    const row=rows.find((x,i)=>test(x.text,i))
    assert(row,'no source for '+key)
    return row
  }
  const context=(i:number,n:number)=>rows.slice(Math.max(0,i-n),i+1).filter(x=>x.page===rows[i].page).map(x=>x.text).join(' ')
  const pins=r.pins.map((label,index)=>{
    assert(/^[A-Z0-9]+$/.test(label))
    const n=index+1
    return find((s,i)=>{
      const heading=context(i,30)
      if(!heading.includes(code)||!/Pin (Functions|Description|Configuration)/i.test(heading))return false
      if(new RegExp('^'+n+' '+label+'\\b').test(s))return s.split(' ').length>2
      // Only use the first numbered column when its package heading is unambiguous.
      const group=heading.split(/Pin (?:Functions|Description)/i).at(-1)!
      return new RegExp('^(?:Table [^ ]+ )?(?:PIN )?(?:NAME )?'+code+'\\b').test(group.trim())&&
        new RegExp('^'+label+' '+n+'\\b').test(s)
    },label)
  })
  assert(new Set(pins.map(p=>p.page)).size===1,'split pin table')
  const ranges=rows.filter(({text:s},i)=>{
    const h=context(i,12)
    if(!/recommended operating conditions/i.test(h)||!/supply voltage/i.test(context(i,3)))return false
    const m=s.match(/(?:supply voltage(?: operating)?|^operating) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\b/i)
    if(!m)return false
    assert(Number(m[1])===r.minV&&Number(m[2])===r.maxV,'conflicting recommended ranges')
    return true
  })
  assert(ranges.length,'missing recommended range')
  const voltage=ranges[0]
  const bypass=find((s,i)=>/decoupl|bypass/i.test(context(i,1))&&
    [...s.matchAll(/(\d+(?:\.\d+)?)\s*[- ]?([µμun])F/gi)].some(m=>Number(m[1])*(m[2].toLowerCase()==='n'?1:1000)===r.nf),'bypass')
  assert(/^(?:AND|OR|XOR|NAND|NOR|XNOR)$/.test(r.logic))
  assert.equal(r.drive,'push-pull')
  // Shared measurement diagrams describe other output types as well.
  const measurementPages=new Set(rows.filter(x=>/parameter measurement information|test circuit and voltage waveforms/i.test(x.text)).map(x=>x.page))
  assert(!rows.some(x=>!measurementPages.has(x.page)&&/open[- ](?:drain|collector) outputs?\b/i.test(x.text)),'incompatible output')
  const fn=find(s=>new RegExp('\\b'+r.logic+' gate','i').test(s),'function')
  const high=find(s=>/\bVOH\b|high.level output (current|voltage)/i.test(s),'source')
  const low=find(s=>/\bVOL\b|low.level output (current|voltage)/i.test(s),'sink')
  return {pins,voltage,bypass,fn,high,low}
}
