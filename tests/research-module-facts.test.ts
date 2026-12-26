import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {reviewFields} from '../src/agents/research/module-facts.ts'
const identity={manufacturer:'Demo',mpn:'X-R',package:'QFN'}
const rows=['MPN|Package|Kind|Field|Value|Unit|Condition',
  'X-R|QFN|operating|vccOperatingMinMv|2.7|V|active',
  'X-R|QFN|operating|vccOperatingMaxMv|3.6|V|active',
  'X-R|QFN|absolute|vccAbsoluteMaxMv|4.0|V|active',
  'X-R|QFN|typical|currentTypicalMa|300|µA|active',
  'X-R|QFN|operating|currentOperatingMaxMa|900|µA|active',
  'X-R|QFN|pin|2|GND|ground|connect','X-R|QFN|pin|1|NC|NC|must-open','X-R|QFN|pin|EP|EP|ground|pad-review']
const required={minMv:3000,maxMv:3300,pins:['1','2','EP'],fields:{vccOperatingMinMv:'active',vccOperatingMaxMv:'active',currentOperatingMaxMa:'active'}}
function source(lines=rows,id='d'){
  const bytes=Buffer.from(lines.join('\n'))
  return {bytes,document:{id,identity,sourceUrl:'https://demo.invalid',finalUrl:'https://demo.invalid',revision:'1',
    sha256:createHash('sha256').update(bytes).digest('hex'),parserVersion:'table/v1',fetchedAt:'2025-01-01',bytes:bytes.length}}
}
test('横表纵表复算相同，保留脚序及原始单位',()=>{
  const columns=rows[0]!.split('|').map((_,i)=>rows.map(row=>row.split('|')[i]).join('|'))
  for(const lines of [rows,columns]){
    const r=reviewFields(identity,[source(lines)],required,[])
    assert(r.ok)
    assert.equal(r.value.limits.currentOperatingMaxMa!.fact.value,0.9)
    assert.equal(r.value.pins.length,3)
    assert(r.value.evidence.some(e=>e.raw.includes('900')&&e.unit==='µA'&&e.locator?.startsWith(lines===rows?'row':'column')))
  }
})
test('绝对最大、典型值、错单位、错封装和缺脚均不得替代',()=>{
  assert(!reviewFields(identity,[source()],{...required,maxMv:3700},[]).ok)
  for(const lines of [rows.filter(r=>!r.includes('900')),rows.slice(0,-1),rows.map(r=>r.replace('QFN','QFP')),
    rows.map(r=>r.replace('900|µA','900|mV')),rows.map(r=>r.replace('900|µA|active','900|µA|idle'))])
    assert(!reviewFields(identity,[source(lines)],required,[]).ok)
  assert(!reviewFields(identity,[{...source(),bytes:Buffer.from('changed')}],required,[]).ok)
  const conflict=reviewFields(identity,[source(),source(rows.map(r=>r.replace('900','901')),'b')],required,[])
  assert(!conflict.ok&&conflict.issues[0]?.code==='SOURCE_CONFLICT')
})
