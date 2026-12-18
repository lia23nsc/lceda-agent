import test from 'node:test';
import assert from 'node:assert/strict';
import {LcscClient} from '../src/lib/partlib/lcsc.ts';
import {fetchPartSource} from '../src/lib/partlib/build.ts';
import {loadPool} from '../src/lib/partlib/part-pool.ts';
import {listLocalParts,hasLocalPart,readLocalPart} from '../src/lib/partlib/local-lib.ts';
import {requireSource} from '../src/lib/partlib/data-policy.ts';
import {reviewSource} from '../scripts/audit-data.ts';

const previous=process.env.WISH_AUTHORIZED_SOURCES;
test.afterEach(()=>{
  if(previous===undefined) delete process.env.WISH_AUTHORIZED_SOURCES;
  else process.env.WISH_AUTHORIZED_SOURCES=previous;
});

test('官方路径不依赖随仓目录，不跨来源授权',async()=>{
  process.env.WISH_AUTHORIZED_SOURCES='easyeda, jlc-cn';
  assert.deepEqual(loadPool(),[]);
  assert.deepEqual(listLocalParts(),[]);
  assert.equal(hasLocalPart('C1525'),false);
  assert.equal(readLocalPart('C1525'),null);
  assert.throws(()=>requireSource('jlcpcb'),/disabled/);
  assert.throws(()=>requireSource('oshwhub'),/disabled/);
  const client=new LcscClient({fetchImpl:async()=>Response.json({code:200,result:{productList:[]}})});
  assert.deepEqual(await client.search('fixture'),[]);
});

test('发布检查覆盖工程、缓存、目录、压缩包和工艺快照',()=>{
  for(const path of ['x.EPRJ3','test/candidates.json','x/.wish/a','out.zip','rules/raw/a','library/test.json','parts/a'])
    assert.ok(reviewSource(path),path);
  assert.equal(reviewSource('src/cli.ts'),null);
});

test('网页搜索、详情及图形在无授权配置时不发请求也不读缓存',async()=>{
  delete process.env.WISH_AUTHORIZED_SOURCES;
  let calls=0;
  const fetchImpl=async()=>{ calls++; throw Error('unexpected request'); };
  const client=new LcscClient({fetchImpl,retries:0});
  await assert.rejects(client.search('fixture'),/disabled/);
  await assert.rejects(client.fetchPart('C123'),/disabled/);
  await assert.rejects(fetchPartSource('C123',{fetchImpl}),/disabled/);
  assert.equal(calls,0);
});
