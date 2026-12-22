import test from 'node:test';
import assert from 'node:assert/strict';
import { freshBoardProbe, freshSessionProbe } from '../src/tools/eda.ts';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const probe = new AsyncFunction('eda', 'setTimeout', freshSessionProbe);

function check(state: () => string, user: () => object) {
  return probe({
    dmt_Project: { getReadyState: state },
    sys_Environment: { getUserInfo: user },
  }, (resume: () => void) => resume());
}

test('fresh waits for synchronous user info after cold start', async () => {
  let calls = 0;
  assert.equal(await check(() => 'notLoaded', () => ++calls === 3 ? { uuid: 'u' } : {}), 'ready');
  assert.equal(calls, 3);
});

test('fresh refuses occupied sessions even during login', async () => {
  for (const state of ['ready', 'loading']) {
    let calls = 0;
    assert.equal(await check(() => state, () => { calls++; return { uuid: 'u' }; }), 'occupied');
    assert.equal(calls, 0);
  }
  let blank = true;
  assert.equal(await check(() => blank ? 'notLoaded' : 'ready', () => { blank = false; return {}; }), 'occupied');
});

test('fresh fails closed on missing login with bounded retries', async () => {
  let calls = 0;
  assert.equal(await check(() => 'notLoaded', () => { calls++; throw Error('no user'); }), 'notLoggedIn');
  assert.equal(calls, 21);
});

const readBoard = new AsyncFunction('eda', 'setTimeout', freshBoardProbe);
const schematic = { uuid: 'sch', page: [{ uuid: 'page' }] };
const pcb = { uuid: 'pcb' };

test('fresh waits for the linked default Board without creating pages', async () => {
  const samples = [[], [{ pcb }], [{ schematic }], [{ schematic, pcb }]];
  const result = await readBoard({
    dmt_Board: { getAllBoardsInfo: () => samples.shift() },
  }, (resume: () => void) => resume());
  assert.equal(result.pageUuid, 'page');
  assert.equal(result.schematicUuid, 'sch');
  assert.equal(result.pcbUuid, 'pcb');
  assert.equal(result.created, false);
});

test('fresh never combines separate Boards or accepts missing document IDs', async () => {
  for (const boards of [[{ schematic }, { pcb }], [{ schematic, pcb: {} }], [{ schematic: { uuid: 'sch' }, pcb }]]) {
    const result = await readBoard({
      dmt_Board: { getAllBoardsInfo: () => boards },
    }, (resume: () => void) => resume());
    assert.equal(result, null);
  }
});
