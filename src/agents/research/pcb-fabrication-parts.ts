import assert from 'node:assert/strict'
import {sameManufacturer} from './library-match.ts'
import type {PcbPart,PcbTarget} from './pcb-transfer.ts'
import {verifyInstance} from './placed.ts'
import {checkInstances} from './sheet-readback.ts'

// Match the complete contents of each container, rejecting unsupported cells, formulas and skipped rows.
function parseItems<T>(text:string,pattern:RegExp,read:(m:RegExpExecArray,i:number)=>T){
  const items:T[]=[]
  while(pattern.lastIndex<text.length){
    const m=pattern.exec(text)
    assert(m);items.push(read(m,items.length))
  }
  assert(items.length)
  return items
}

const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}
function bomRows(files:Map<string,string>){
  const types=files.get('[Content_Types].xml'),book=files.get('xl/workbook.xml')!,links=files.get('xl/_rels/workbook.xml.rels')!
  assert(types&&files.get('_rels/.rels')&&[...files.keys()].filter(k=>k.startsWith('xl/worksheets/')).length===1)
  assert([...files.values()].every(s=>!/<!(?:DOCTYPE|ENTITY)|TargetMode="External"|<f[ >]/i.test(s)))
  const sheets=book.match(/<sheet [^>]*\/>/g),rels=links.match(/<Relationship [^>]*\/worksheet"[^>]*\/>/g)
  assert(sheets?.length===1&&rels?.length===1&&sheets[0].includes('state="visible"')&&rels[0].includes('Target="worksheets/sheet1.xml"'))
  const id=/ r:id="(rId\d+)"/.exec(sheets[0])?.[1]
  assert(id&&rels[0].includes(` Id="${id}"`))
  const shared=files.get('xl/sharedStrings.xml')!.match(/<sst\b[^>]*>([\s\S]+)<\/sst>/)![1]
  const strings=parseItems(shared,/<si><t(?: xml:space="preserve")?>([^<]*)<\/t><\/si>/y,m=>
    m[1].replace(/&(amp|lt|gt|quot|apos);/g,(_,name)=>entities[name]))
  const data=files.get('xl/worksheets/sheet1.xml')!.match(/<sheetData>([\s\S]+)<\/sheetData>/)![1]
  const rows=parseItems(data,/<row r="(\d+)"[^>]*>(.*?)<\/row>/y,([,row,body],i)=>{
    assert(row===String(i+1))
    return parseItems(body,/<c r="([A-Z]\d+)"( t="s")?><v>(\d+)<\/v><\/c>/y,([,key,shared,v],j)=>{
      assert(key===String.fromCharCode(65+j)+row&&(!shared||+v<strings.length))
      return shared?strings[+v]:v
    })
  })
  // LCEDA appends one empty shared string in column A after the final part.
  const last=rows.at(-1)!
  if(last.length===1&&last[0]==='')rows.pop()
  return rows
}

function pickRows(bytes:Buffer){
  assert(bytes.readUInt16LE()===0xfeff)
  const [header,...lines]=new TextDecoder('utf-16le',{fatal:true}).decode(bytes).replace(/\r?\n$/,'').split(/\r?\n/)
  return [header.split('\t'),...lines.map(line=>line.split('\t').map(v=>{
    assert(/^"(?:[^"]|"")*"$/.test(v));return v.slice(1,-1).replaceAll('""','"')
  }))]
}

function table([keys,...rows]:string[][],required:string[]){
  assert(new Set(keys).size===keys.length&&required.every(k=>keys.includes(k)))
  return rows.map(values=>{
    assert(values.length===keys.length)
    return (key:string)=>values[keys.indexOf(key)]
  })
}

export function compareBom(files:Map<string,string>,{input:{design:{library}}}:PcbTarget,parts:PcbPart[]){
  const footprint=new Map<string,string>()
  const rows=table(bomRows(files),['Quantity','Designator','Footprint','Manufacturer Part','Manufacturer','Supplier Part','Supplier'])
  for(const cell of rows){
    const refs=cell('Designator').split(',').map(r=>r.trim())
    assert(String(refs.length)===cell('Quantity')&&cell('Supplier')==='LCSC'&&cell('Footprint').trim())
    for(const ref of refs){
      const d=library.get(ref)
      assert(!footprint.has(ref)&&d&&d.mpn===cell('Manufacturer Part')&&d.lcsc===cell('Supplier Part')&&
        sameManufacturer(d.manufacturer,cell('Manufacturer')))
      footprint.set(ref,cell('Footprint'))
    }
  }
  assert(footprint.size===library.size&&library.size===parts.length)
  return footprint
}

export function comparePick(bytes:Buffer,{input:{design:{library}},binding,plan}:PcbTarget,parts:PcbPart[],footprint:Map<string,string>){
  checkInstances(plan,binding)
  const pending=new Map(parts.map(p=>[p.ref,p]))
  const rows=table(pickRows(bytes),['Designator','Device','Footprint','Mid X','Mid Y','Ref X','Ref Y','Pad X','Pad Y','Pins','Layer','Rotation','SMD','Supplier'])
  for(const cell of rows){
    const ref=cell('Designator'),p=pending.get(ref),first=p?.pads.find(a=>a.number==='1'),d=library.get(ref)
    assert(p&&first&&d&&d.mpn===cell('Device')&&cell('Supplier')==='LCSC')
    const alias=binding.pages.find(page=>page.instances?.[ref])?.instances?.[ref]
    assert(alias?verifyInstance(alias.componentId,{...alias.instance,footprintUuid:p.footprintUuid},d,alias):p.footprintUuid===d.footprintUuid)
    assert(cell('Footprint')===footprint.get(ref)&&cell('Pins')===String(p.pads.length)&&cell('Layer')===(p.layer===1?'T':'B'))
    assert(p.pads.every(a=>a.layer===(a.plated?12:p.layer)))
    // The four orthogonal bottom-side exports retain SDK board coordinates and angle.
    assert(p.layer===1||p.layer===2)
    assert(cell('SMD')===(p.pads.some(a=>a.plated)?'No':'Yes'))
    const angle=cell('Rotation')
    assert(/^(?:0|90|180|270)$/.test(angle)&&Math.abs((+angle-p.rotation)/360-Math.round((+angle-p.rotation)/360))<1e-12)
    for(const [kind,site] of [['Mid',p],['Ref',p],['Pad',first]] as const)for(const axis of ['x','y'] as const){
      const m=/^(-?\d+(?:\.\d+)?)mm$/.exec(cell(`${kind} ${axis.toUpperCase()}`))
      assert(m&&Math.abs(+m[1]-site[axis]*0.0254)<=0.00051)
    }
    pending.delete(ref)
  }
  assert(!pending.size)
}
