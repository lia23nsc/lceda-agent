import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeProgress, renderProgress, type ProgressStep } from '../src/agent/progress.ts';

/**
 * 超步数时的进度摘要。
 *
 * 实测问题：某次两级电路跑到 40 步被截断，其实原理图 ERC 已通过、PCB 已同步、
 * 只差最后布线——但输出只有一句「超过最大步数 40，已中止」，
 * 用户以为什么都没做成，只能从头再来。
 */

const s = (tool: string, ok = true, data?: unknown): ProgressStep => ({ tool, ok, data });
const fabData = {
  gate: { ok: true },
  files: [
    { kind: 'gerber', path: '/tmp/board.zip', bytes: 100 },
    { kind: 'bom', path: '/tmp/bom.xlsx', bytes: 80 },
    { kind: 'pickplace', path: '/tmp/pick-and-place.csv', bytes: 60 },
  ],
};

test('什么都没做：提示建工程', () => {
  const r = summarizeProgress([]);
  assert.equal(r.headline, '刚开始，还没建立工程');
  assert.equal(r.done.length, 0);
  assert.match(r.nextAction, /eda_project/);
});

test('只建了工程：提示放器件', () => {
  const r = summarizeProgress([s('eda_project')]);
  assert.equal(r.headline, '工程已建，还没放器件');
  assert.ok(r.done.includes('工程与图页已建立'));
  assert.match(r.nextAction, /eda_place/);
});

test('放了器件没连线：报数量 + 提示连线', () => {
  const r = summarizeProgress([s('eda_project'), s('eda_place'), s('eda_place'), s('eda_place')]);
  assert.equal(r.headline, '已放 3 个器件，还没连线');
  assert.ok(r.done.some((d) => d.includes('3 个器件')));
  assert.ok(r.remaining.some((x) => x.includes('eda_wiring')));
});

test('连好线没同步：指出原理图完成、PCB 未开始', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 7 }),
  ]);
  assert.equal(r.headline, '原理图已连好，还没同步到 PCB');
  assert.ok(r.done.some((d) => d.includes('7 段')));
  assert.ok(r.remaining.some((x) => x.includes('eda_pcb_sync')));
});

test('幂等短路时要说明「未改动」而不是「画了 0 段」', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 0, unchanged: true }),
  ]);
  assert.ok(r.done.some((d) => d.includes('幂等')), `实际：${r.done.join(' / ')}`);
});

test('单引脚网络要列进「还没做」', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 3, singlePinNets: ['NC_X(U1.4)', 'VOUT(U1.5)'] }),
  ]);
  assert.ok(r.remaining.some((x) => x.includes('2 个单引脚网络')), `实际：${r.remaining.join(' / ')}`);
});

test('原理图 ERC 通过要明确记一笔', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_review', true, { verdict: 'pass' }),
  ]);
  assert.ok(r.done.some((d) => d.includes('ERC 0 error')));
});

test('原理图 ERC 没过：不能算完成，要进 remaining', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_review', true, { verdict: 'fail' }),
  ]);
  assert.ok(!r.done.some((d) => d.includes('ERC 0 error')));
  assert.ok(r.remaining.some((x) => x.includes('mustFix')));
});

test('布线未完成：要说「还剩 N 条」，不能说成「已布线」', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_outline'),
    s('eda_pcb_layout'),
    s('eda_pcb_route', true, { ratlinesAfter: 3, complete: false }),
  ]);
  assert.equal(r.headline, 'PCB 布到一半');
  assert.ok(r.done.some((d) => d.includes('还剩 3 条')), `实际：${r.done.join(' / ')}`);
  assert.ok(!r.done.includes('已布线'), '不能声称已布线');
  assert.match(r.nextAction, /排查|暂停|手工/, '应要求排查、人工处理或暂停');
  assert.doesNotMatch(r.nextAction, /eda_fab|导出制造|交付/, '仍有飞线时不能建议导出或交付');
});

for (const remaining of [1, 5, 6]) {
  test(`布线剩 ${remaining} 条飞线：一律不建议导出`, () => {
    const r = summarizeProgress([
      s('eda_project'),
      s('eda_place'),
      s('eda_wiring', true, { wires: 5 }),
      s('eda_pcb_sync'),
      s('eda_pcb_route', true, { ratlinesAfter: remaining, complete: false }),
    ]);
    assert.ok(r.done.some((d) => d.includes(`还剩 ${remaining} 条`)));
    assert.doesNotMatch(r.nextAction, /eda_fab|导出制造|交付/);
  });
}

test('飞线数为 null：不得把未知读数当成布通', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: null, complete: false }),
  ]);
  assert.match(r.nextAction, /复核|未核实|未知/);
  assert.doesNotMatch(r.nextAction, /eda_fab|导出制造|交付/);
});

test('布线全部布通：才能记「已布线」', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: true }),
  ]);
  assert.ok(r.done.includes('已布线'));
  assert.ok(!r.done.some((d) => d.includes('未完成')));
});

test('布线未完成后的丝印记录不能被丢掉', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_outline'),
    s('eda_pcb_layout'),
    s('eda_pcb_route', true, { ratlinesAfter: 3, complete: false }),
    s('eda_pcb_silkscreen'),
  ]);
  assert.ok(r.done.some((d) => d.includes('还剩 3 条')));
  assert.ok(r.done.includes('丝印已加'), `实际：${r.done.join(' / ')}`);
  assert.equal(r.headline, 'PCB 布到一半');
});

test('先成功后失败：最近一次失败不能沿用旧“已布线”', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: true }),
    s('eda_pcb_route', false),
  ]);
  assert.ok(!r.done.includes('已布线'));
  assert.ok(r.done.includes('最近一次布线失败'));
  assert.match(r.nextAction, /复核|排查|暂停/);
});

test('0 飞线但完成标记 false：仍按未完成处理', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: false }),
  ]);
  assert.ok(!r.done.includes('已布线'));
  assert.ok(r.done.some((d) => d.includes('布线未完成')));
});

test('导出后：指出流程走完 + 提醒复核 DRC', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: true }),
    s('eda_fab', true, fabData),
  ]);
  assert.equal(r.headline, '当前制造包待文件复核');
  assert.ok(r.done.some((d) => d.includes('Gerber')));
  assert.match(r.nextAction, /文件|SHA-256|复核/);
});

test('导出成功后再布局失败：旧包不能继续算交付', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: true }),
    s('eda_fab', true, fabData),
    s('eda_pcb_layout', false),
  ]);
  assert.equal(r.headline, '当前制造包已失效');
  assert.ok(!r.done.some((d) => d.includes('文件元数据')));
  assert.match(r.nextAction, /失效|重新 eda_fab/);
});

test('最新导出失败不能沿用更早的成功包', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 5 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 0, complete: true }),
    s('eda_fab', true, fabData),
    s('eda_fab', false),
  ]);
  assert.equal(r.headline, '当前制造包已失效');
  assert.ok(!r.done.some((d) => d.includes('文件元数据')));
  assert.match(r.nextAction, /失效|导出失败|重新 eda_fab/);
});

test('失败的步骤不算完成（只看 ok:true）', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', false), // 连线失败
  ]);
  assert.match(r.headline, /还没连线|已放/);
  assert.ok(r.remaining.some((x) => x.includes('eda_wiring')));
});

test('renderProgress 输出人可读的多行文本', () => {
  const r = summarizeProgress([
    s('eda_project'),
    s('eda_place'),
    s('eda_wiring', true, { wires: 4 }),
    s('eda_pcb_sync'),
    s('eda_pcb_route', true, { ratlinesAfter: 2, complete: false }),
  ]);
  const text = renderProgress(r);
  assert.match(text, /^进度：/);
  assert.match(text, /已完成：/);
  assert.match(text, /建议：/);
  assert.ok(text.split('\n').length >= 4, '应是多行结构化文本');
});
