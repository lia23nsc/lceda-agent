import test from 'node:test'
import assert from 'node:assert/strict'
import {parsePdfFactPages} from '../src/agents/research/pdf-page-table.ts'
const identity={manufacturer:'TI',mpn:'TMP117AIDRVR',package:'WSON (DRV)'}
test('extracts complete pin and recommended supply rows from text-layer pages',()=>{
 const pages=[{page:1,text:'cover'},{page:2,text:'4 Pin Configuration and Functions ADD0 4 C1 I Address select. ALERT 3 C2 O Alert. GND 2 B2 — Ground SCL 1 A2 I Clock SDA 6 A1 I/O Data V+ 5 B1 I Supply Specifications'},{page:3,text:'6.3 Recommended Operating Conditions Supply voltage 1.8 3.3 5.5 V Supply voltage 1.7 5.5 V 6.4 Thermal Information'}]
 const r=parsePdfFactPages(identity,pages)
 assert(r.ok)
 assert.match(r.value[1]!.text,/pin\|1\|SCL\|I\|connect/)
 assert.match(r.value[2]!.text,/vccOperatingMinMv\|1700\|mV/)
})
test('blocks incomplete or ambiguous text instead of emitting facts',()=>{
 const r=parsePdfFactPages(identity,[{page:1,text:'Pin Configuration and Functions SDA 1 A1 I/O Specifications'}])
 assert(!r.ok&&r.issues[0]!.code==='SOURCE_UNVERIFIED')
})
