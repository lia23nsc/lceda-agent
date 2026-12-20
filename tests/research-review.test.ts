import test from 'node:test'
import assert from 'node:assert/strict'
import {reviewFacts} from '../src/agents/research/review.ts'
import {extractFacts} from '../src/agents/research/extract.ts'
import type {RequestV1} from '../src/agents/research/request.ts'
const identity={manufacturer:'Demo',mpn:'X',package:'A'}
const doc={id:'d',identity,sourceUrl:'https://example.invalid',finalUrl:'https://example.invalid',revision:'1',sha256:'a'.repeat(64),parserVersion:'1',fetchedAt:'2025-01-01',bytes:20}
const known=(value:string)=>({fact:{source:'user',value},evidenceIds:['u']})
const request={kind:'can',target:known('X'),manufacturer:known('Demo'),package:known('A')} as RequestV1
test('missing locator and altered cached values fail even with approved flag',()=>{
 const r=extractFacts(identity,doc,[{page:1,text:'MPN|Package|Kind|Field|Value|Unit|Condition\nX|A|pin|1|VCC|VCC|connect\nX|A|operating|vccOperatingMaxMv|5|V|25C'}],'|')
 assert(r.ok)
 const d=r.value
 const check=()=>reviewFacts(request,d,[doc],['vccOperatingMaxMv'])
 assert(check().ready)
 d.limits.vccOperatingMaxMv.fact.value=7000
 assert(!check().ready)
 d.limits.vccOperatingMaxMv.fact.value=5000
 delete d.evidence[1].page
 assert(!check().ready)
})
import {parseShtPages} from '../src/agents/research/review.ts'
test('reject an unverified revision and missing ordering row',()=>{
 assert.throws(()=>parseShtPages([], 'bad'))
 assert.throws(()=>parseShtPages([{page:1,text:'Version 7.3'}], '8db4a43f17149b76811cfb504caaeca4ef844ddc710cb9b45905c51c7ddfe3c2'))
})
