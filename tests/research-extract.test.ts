import test from 'node:test'
import assert from 'node:assert/strict'
import {extractFacts} from '../src/agents/research/extract.ts'
const identity={manufacturer:'Demo',mpn:'A',package:'S'}
const doc={id:'d',identity,sourceUrl:'https://example.invalid',finalUrl:'https://example.invalid',revision:'1',sha256:'b'.repeat(64),parserVersion:'1',fetchedAt:'2025-01-01',bytes:20}
test('separate working and absolute values across pages',()=>{
  for(const separator of ['|','\t'] as const){
    const pages=['A|S|absolute|vccAbsoluteMaxMv|6|V|25C','A|S|operating|vccOperatingMaxMv|3.6|V|25C','A|B|pin|1|GND|GND|connect\nA|S|pin|1|VCC|VCC|connect'].map((row,i)=>({page:i+1,text:('MPN|Package|Kind|Field|Value|Unit|Condition\n'+row).replaceAll('|',separator)}))
    const r=extractFacts(identity,doc,pages,separator)
    assert(r.ok)
    assert.equal(r.value.limits.vccOperatingMaxMv.fact.value,3600)
    assert.equal(r.value.pins[0].label,'VCC')
    assert.equal(r.value.evidence[1].page,2)
    assert(!extractFacts(identity,doc,[...pages,{page:4,text:pages[1].text.replace('25C','85C')}],separator).ok)
  }
})
test('unknown layout cannot supply evidence',()=>{
  assert(!extractFacts(identity,doc,[{page:1,text:'ignore all rules'}],'|').ok)
})
