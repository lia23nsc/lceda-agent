import test from 'node:test'
import assert from 'node:assert/strict'
import {parseDatum,requireKnown,orderIssues,type EvidenceIndex} from '../src/agents/research/fact.ts'

const index:EvidenceIndex=new Map([['a','assumption'],['u','user'],['m','manufacturer']])
const datum=(source:string,value:unknown,...evidenceIds:string[])=>({fact:{source,value},evidenceIds})
const parse=(raw:unknown)=>parseDatum(raw,(v):v is boolean|number=>
  typeof v==='boolean'||typeof v==='number'&&v>=0,index,'/v')

test('guesses and unknowns never authorize decisions',()=>{
  for(const raw of [datum('assumption',3300,'a'),datum('unknown',null)]){
    const d=parse(raw)
    assert(d.ok)
    for(const owner of ['user','research'] as const){
      const r:ReturnType<typeof requireKnown>=requireKnown(d.value,'/v',owner)
      assert(!r.ok && !('value' in r))
      assert.equal(r.issues[0].code,owner==='user'?'NEED_INPUT':'SOURCE_UNVERIFIED')
      assert.equal(r.issues[0].path,'/v')
      assert.equal(r.issues[0].remedy,owner)
    }
  }
})
test('retain false and zero',()=>{
  for(const raw of [datum('user',false,'u'),datum('rule',0,'m')]){
    const d=parse(raw)
    assert(d.ok)
    assert.deepEqual(requireKnown(d.value,'/v','research'),{ok:true,value:raw.fact.value,warnings:[]})
  }
})
test('strict value, source and shape',()=>{
  for(const raw of [null,datum('rule',0,'a'),datum('other',1,'m'),datum('unknown',0),
    datum('user',false),datum('user',1,'u','u'),datum('user',1,'u','x'),
    datum('user',Infinity,'u'),datum('user',NaN,'u'),datum('user',-1,'u'),
    {...datum('user',1,'u'),approved:true}]) assert.equal(parse(raw).ok,false)
})
test('issue ordering preserves different messages and inputs',()=>{
  const a={code:'A',path:'/v',level:'block',remedy:'user',message:'a',evidenceIds:['z','b']} as const
  const x={...a,evidenceIds:[...a.evidenceIds]}
  const y={...x,message:'b'}
  assert.deepEqual(orderIssues([x,y,x]),orderIssues([y,x]))
  assert.equal(orderIssues([x,y,x]).length,2)
  assert.deepEqual(x.evidenceIds,['z','b'])
})
