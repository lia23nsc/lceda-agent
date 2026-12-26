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
  // TI orderable suffixes may contain qualification or temperature codes
  // between the family and package code (for example TMP117AI...DRV). The
  // package code is already bound to the exact order row above, so requiring
  // a contiguous family+code prefix would reject valid official orders.
  assert(code&&pkg.endsWith('('+code+')')&&mpn.slice(family.length).includes(code),'package mismatch')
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
const gates=/\b(exclusive[-‐‑– ]n?or|xn?or|n?or|n?and) gate\b(?! burrs?\b)/gi
const openOutput=/\bopen[-‐‑– ]?(?:drain|collector)\b/i
const sectionTitle=/^(?:[\d.]+ )?(recommended operating conditions|absolute maximum ratings|electrical characteristics|parameter measurement information|test circuit and voltage waveforms)\b/i
const diagramLabel=(section:string,text:string)=>/^(parameter|test)/i.test(section)&&/^(?:Open Drain|3-STATE AND OPEN-DRAIN OUTPUTS)$/i.test(text)
const caption=/^(?:Table \S+ )?Pin (?:Functions?|Descriptions?|Attributes?)\b/i
const entry=/^(?:(\d+) ([A-Z][A-Z0-9]*) |([A-Z][A-Z0-9]*) (\d+(?: (?:[A-Z]+)?\d+)*)(?: |$))/
const compact=(s:string)=>s.trim().replace(/\s+/g,' ')

// Retain line addresses and the horizontal alignment of wrapped package headings.
function reviewRows(pages:Page[]){
  const result:Row[]=[]
  for(const {text,page} of pages){
    const lines=text.split(/\r?\n/).map((raw,i)=>({line:i+1,raw,text:compact(raw)})).filter(x=>x.text)
    const picked=new Set<number>(),preserve=new Set<number>()
    for(const [i,{text:s}] of lines.entries()){
      if(caption.test(s)){
        picked.add(i)
        let data=false
        for(let j=i+1;j<Math.min(i+31,lines.length);j++){
          const line=lines[j].text
          if(caption.test(line)||/^Figure /i.test(line))break
          if(entry.test(line))data=true
          else if(data)break
          else preserve.add(j)
          picked.add(j)
        }
      }else if(/^(?:Figure \S+ )?[A-Z0-9]+(?: or [A-Z0-9]+)* package\b/i.test(s)){
        picked.add(i)
        if(/^\d+-pin/i.test(lines[i+1]?.text??''))picked.add(i+1)
      }else if(s.match(gates)||openOutput.test(s)||sectionTitle.test(s)||/push.pull|(?:high|low).level output (?:current|voltage)|^VO[HL]\b/i.test(s)){
        picked.add(i)
        if(s.match(gates))picked.add(i-1)
      }else if(/supply voltage|^operating \d|decoupl|bypass|\d\s*-?\s*[µμun]F\b/i.test(s)){
        picked.add(i-1).add(i).add(i+1)
      }
    }
    for(const [i,row] of lines.entries())if(picked.has(i)){
      result.push({page,line:row.line,text:preserve.has(i)?row.raw:row.text})
    }
  }
  assert(result.length<=240,'review evidence exceeds row budget')
  return result
}

export function evidenceRows(pages:Page[],family:string,mode?:'review'){
  assert(pages.length&&pages.every((p,i)=>p.page===i+1&&typeof p.text==='string'))
  assert(pages.slice(0,3).some(p=>p.text.toUpperCase().includes(family)),'unrelated PDF')
  if(mode==='review')return reviewRows(pages)
  const rows:Row[]=[]
  for(const p of pages){
    const lines=p.text.split(/\r?\n/).map(s=>s.trim().replace(/\s+/g,' '))
    const seen=new Set<number>()
    let section=''
    for(const [i,s] of lines.entries()){
      section=s.match(sectionTitle)?.[1]??section
      const output=openOutput.test(s)&&!diagramLabel(section,s)
      if(!output&&!s.match(gates)&&!/pin functions|pin configuration|pin attributes|pin description|\b(?:A|B|Y|VCC|GND)\s+\d\b|\b\d\s+(?:A|B|Y|VCC|GND)\b|supply voltage|operating voltage|bypass|decoupl|[0-9]\s*[- ]?(?:µ|μ|u|n)F\b|\bAND gate|positive[- ]AND|push.pull|function table|logic diagram|recommended operating conditions|DBV\b/i.test(s))continue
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
// A package name on the next line belongs only to the aligned comma-terminated cell.
function packageColumns(header:string[]){
  for(let i=1;i<header.length;i++){
    const prior=header[i-1],name=header[i].trim()
    if(!/^[A-Z0-9]+$/.test(name)||!/,\s{2,}\S/.test(prior))continue
    const matches=[...prior.matchAll(/\b[A-Z0-9]+,(?=\s{2,}\S)/g)]
      .filter(m=>Math.abs(m.index-header[i].indexOf(name))<=2)
    assert.equal(matches.length,1,'ambiguous wrapped package column')
    const end=matches[0].index+matches[0][0].length
    header[i-1]=prior.slice(0,end)+name+prior.slice(end)
    header[i]=''
  }
  return header.join(' ').replace(/\b(?:PIN|NO\.?|TYPE(?:\(\d+\))?|DESCRIPTION|NAME|PACKAGE)\b/gi,'')
    .replace(/,\s*/g,',').trim().split(/\s+/).filter(x=>/^[A-Z0-9,]+$/.test(x))
}

// A row can only support a pin in one complete table. Missing cells in flattened PDFs are ambiguous.
function pinTable(rows:Row[],labels:string[],code:string,raw:string[][]){
  assert(labels.every(s=>/^[A-Z0-9]+$/.test(s)))
  let pins:Row[]|undefined
  let start=0
  for(const [i,title] of rows.entries()){
    if(!caption.test(title.text))continue
    const before=rows.slice(Math.max(start,i-30),i).filter(x=>x.page===title.page)
    start=i+1
    const block=rows.slice(i+1,i+31)
    const end=block.findIndex(x=>x.page!==title.page||caption.test(x.text))
    if(end>=0)block.length=end
    const first=block.findIndex(x=>entry.test(x.text))
    if(first<0)continue
    const columns=packageColumns([title.text.replace(caption,''),...block.slice(0,first).map(x=>raw[x.page-1][x.line-1])])
    if(!columns.length){
      const pkg=before.at(-1)?.text.match(/^([A-Z0-9]+) package\b/i)
      const figure=new RegExp(`^Figure \\S+ (?:[A-Z0-9]+ or )*${code}(?: or [A-Z0-9]+)* package,? ${labels.length}-pin\\b`,'i')
      if(pkg?pkg[1]!==code:!before.some((x,j)=>figure.test(x.text+' '+before[j+1]?.text)))continue
      columns.push(code)
    }
    const index=columns.findIndex(c=>c.split(',').includes(code))
    if(index<0)continue
    assert.equal(columns.filter(c=>c.split(',').includes(code)).length,1,'ambiguous package column')
    const at=new Map<number,Row>()
    for(const row of block.slice(first)){
      const m=row.text.match(entry)
      if(!m)break
      const label=m[2]??m[3],numbers=(m[1]??m[4]).split(' ')
      if(label==='NC'&&!labels.includes(label)&&numbers.length<columns.length)continue
      assert.equal(numbers.length,columns.length,'missing pin column')
      const n=Number(numbers[index])
      assert(Number.isInteger(n),'non-numeric package position')
      assert(labels[n-1]===label&&!at.has(n),'conflicting pin '+n)
      at.set(n,row)
    }
    assert.equal(at.size,labels.length,'incomplete pin table')
    pins??=labels.map((_,n)=>at.get(n+1)!)
  }
  assert(pins,'no pin table for '+code)
  return pins
}
// Resolve citations independently of the model's row guesses, including split PDF lines.
export function locateProof(r:Reading,pages:Page[],code:string){
  compareReadings(r,r)
  assert(/^[A-Z0-9]+$/.test(code))
  assert(pages.every((p,i)=>p.page===i+1))
  const raw=pages.map(p=>p.text.split(/\r?\n/))
  const rows=raw.flatMap((lines,p)=>lines.map((s,i)=>({page:p+1,line:i+1,text:compact(s)}))).filter(x=>x.text)
  const pins=pinTable(rows,r.pins,code,raw)
  let section=''
  const sections=rows.map((x,i)=>{
    if(x.page!==rows[i-1]?.page)section=''
    const title=x.text.match(sectionTitle)
    if(title)section=title[1].toLowerCase().split(' ')[0]
    return section
  })
  const usable=(i:number)=>!['absolute','parameter','test'].includes(sections[i])
  const find=(test:(s:string,i:number)=>boolean,key:string)=>{
    const row=rows.find((x,i)=>usable(i)&&test(x.text,i))
    assert(row,'no source for '+key)
    return row
  }
  const context=(i:number,n:number)=>rows.slice(Math.max(0,i-n),i+1).filter(x=>x.page===rows[i].page).map(x=>x.text).join(' ')
  const ranges=rows.filter(({text:s},i)=>{
    if(sections[i]!=='recommended'||!/supply voltage/i.test(context(i,3)))return false
    const m=s.match(/(?:supply voltage(?: operating)?|^operating) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)\b/i)
    if(!m)return false
    assert(Number(m[1])===r.minV&&Number(m[2])===r.maxV,'conflicting recommended ranges')
    return true
  })
  assert(ranges.length,'missing recommended range')
  const voltage=ranges[0]
  const bypasses=rows.filter(({text:s},i)=>{
    if(!usable(i)||!/decoupl|bypass/i.test(context(i,1)))return false
    const single=/single supply,/i.test(context(i,1))&&r.pins.filter(label=>label==='VCC').length===1
    const local=single?s.split(/ and if .*multiple .*terminals/i)[0]:s
    const values=[...local.matchAll(/(\d*\.\d+|\d+)\s*[- ]?([µμun])F\b/gi)]
    if(/in parallel/i.test(local)||/^and .*in parallel/i.test(rows[i+1]?.text??''))return false
    if(values.length!==1)return false // Several values in parallel do not specify a single local capacitor.
    const m=values[0]
    assert.equal(Number(m[1])*(m[2].toLowerCase()==='n'?1:1000),r.nf,'conflicting bypass values')
    return true
  })
  const bypass=bypasses[0]
  assert(bypass,'no source for bypass')
  assert(/^(?:AND|OR|XOR|NAND|NOR|XNOR)$/.test(r.logic))
  assert.equal(r.drive,'push-pull')
  let fn:Row|undefined
  for(const [i,x] of rows.entries()){
    assert(!openOutput.test(x.text)||diagramLabel(sections[i],x.text),'incompatible output')
    for(const m of x.text.matchAll(gates)){
      const prior=context(i,1).slice(0,m.index-x.text.length)
      if(/for example, when [^.]*inputs of a [\w-]+ $/i.test(prior)&&/^ are used\b/i.test(x.text.slice(m.index+m[0].length)))continue
      const exclusive=/\bexclusive[-‐‑–]? $/i.test(prior)&&/^n?or$/i.test(m[1])
      const logic=(exclusive?'X':'')+m[1].toUpperCase().replace(/^EXCLUSIVE./,'X')
      assert.equal(logic,r.logic,'conflicting gate functions')
      if(usable(i))fn??=x
    }
  }
  assert(fn,'no source for function')
  const high=find(s=>/\bVOH\b|high.level output (current|voltage)/i.test(s),'source')
  const low=find(s=>/\bVOL\b|low.level output (current|voltage)/i.test(s),'sink')
  return {pins,voltage,bypass,fn,high,low}
}
