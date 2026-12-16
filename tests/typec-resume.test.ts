import test from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptStore } from '../src/agent/transcript.ts';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('恢复转录拒绝错误身份、缺步、重复与已结束记录',t=>{
  const dir=mkdtempSync(join(tmpdir(),'resume-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const log=new TranscriptStore(dir);
  log.start('task','model',dir);
  const resume=()=>TranscriptStore.resume(dir,'task','model',['place']);
  assert.throws(resume);
  log.step(0,'place',{},true,1,{});
  assert.throws(()=>TranscriptStore.resume(dir,'task','wrong',['place']));
  const continued=resume();
  continued.step(1,'wire',{},true,1,{});
  assert.throws(resume);
  continued.end(true,'done');
  assert.equal(TranscriptStore.list(dir)[0]?.steps,2);
  assert.throws(()=>TranscriptStore.resume(dir,'task','model',['place','wire']));
});
