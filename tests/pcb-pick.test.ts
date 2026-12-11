import assert from 'node:assert/strict';
import test from 'node:test';
import { pickBoard, pcbPickJs, BOARD_LIST_JS, type BoardInfo } from '../src/lceda/pcb-resolve.ts';

/**
 * 选板：从多块板里选出「当前上下文对应的那块 PCB」。
 *
 * 背景：项目里有 11 处各自写了一遍选板，写法都是「取第一块同时有原理图和 PCB 的板」，
 * 没有一处对照当前原理图。一个工程里有多块板时就会选到别的板，把旧器件带进来——
 * 实测原理图只放了 2~3 个器件，同步后 PCB 上有 6 个。
 */

const board = (name: string, schUuid: string, schName: string, pcbUuid: string): BoardInfo => ({
  name,
  schematic: { uuid: schUuid, name: schName },
  pcb: { uuid: pcbUuid, name: 'PCB1' },
});

// 一个工程里攒了三块板：旧板带着旧器件，当前上下文是第三块
const OLD_A = board('Board_A', 'sch-a', 'Schematic1', 'pcb-a');
const OLD_B = board('Board_B', 'sch-b', 'Schematic2', 'pcb-b');
const CUR = board('Board_CUR', 'sch-cur', 'Schematic_CUR', 'pcb-cur');

test('核心场景：当前原理图对应第三块板，不能选到前面的旧板', () => {
  const r = pickBoard([OLD_A, OLD_B, CUR], 'sch-cur', 'Schematic_CUR');
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'schematic-match');
  assert.equal(r.board.pcb?.uuid, 'pcb-cur', '必须选当前原理图对应的 PCB');
});

test('旧写法会选错：不带原理图信息时取的是第一块，即旧板', () => {
  // 这就是修复前所有工具的行为，也是「旧器件被带进来」的直接原因
  const r = pickBoard([OLD_A, OLD_B, CUR]);
  assert.equal(r.board.pcb?.uuid, 'pcb-a');
  assert.equal(r.reason, 'linked');
});

test('uuid 对不上时退回按原理图名字匹配', () => {
  const r = pickBoard([OLD_A, CUR], '不存在的uuid', 'Schematic_CUR');
  assert.equal(r.reason, 'schematic-match');
  assert.equal(r.board.pcb?.uuid, 'pcb-cur');
});

test('当前原理图没有对应的板时，退回第一块有关联的板', () => {
  const r = pickBoard([OLD_A, CUR], 'sch-unknown', 'Unknown');
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'linked');
  assert.equal(r.board.pcb?.uuid, 'pcb-a');
});

test('只有一块板时直接用它', () => {
  const r = pickBoard([CUR]);
  assert.equal(r.board.pcb?.uuid, 'pcb-cur');
});

test('没有原理图关联、只有 PCB 的板也能选出，但标明是 pcb-only', () => {
  const only: BoardInfo = { name: 'X', pcb: { uuid: 'pcb-x' } };
  const r = pickBoard([only]);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'pcb-only');
  assert.equal(r.board.pcb?.uuid, 'pcb-x');
});

test('一块板都没有、或返回值不是数组时，明确说没有', () => {
  assert.deepEqual(pickBoard([]), { ok: false, reason: 'no-board' });
  assert.deepEqual(pickBoard(undefined as never), { ok: false, reason: 'no-board' });
  // 有 schematic 但没有 pcb 的不算可用
  assert.deepEqual(pickBoard([{ name: 'Y', schematic: { uuid: 's' } }]), { ok: false, reason: 'no-board' });
});

test('pcbPickJs：优先按 uuid 找，找不到才退回第一块有关联的板', () => {
  const js = pcbPickJs('pcb-cur');
  assert.ok(js.includes('"pcb-cur"'), '目标 uuid 要注入到脚本里');
  assert.ok(js.indexOf('String(b.pcb.uuid) === __want') < js.indexOf('b.pcb && b.schematic'), 'uuid 匹配必须排在退回规则之前');
});

test('编辑器端脚本是纯 JS：不含反引号、不含 TS 语法', () => {
  for (const js of [pcbPickJs('x'), BOARD_LIST_JS]) {
    assert.ok(!js.includes('`'), '不能有反引号');
    assert.ok(!/\b(const|let)\s+\w+\s*:\s*[A-Za-z]/.test(js), '不能有 TS 类型注解');
    assert.ok(!/\]!/.test(js), '不能有非空断言');
  }
});
